from collections import Counter
import random
import secrets
import json
import os
from pathlib import Path
from threading import Lock

DICE_JSON_LOCK = Lock()
DICE_JSON_PATH = Path(__file__).resolve().parent.parent / "data" / "catan" / "dice.json"
print(DICE_JSON_PATH)
HARDCODED_36 = [
    [1, 1], [1, 2], [1, 3], [1, 4], [1, 5], [1, 6],
    [2, 1], [2, 2], [2, 3], [2, 4], [2, 5], [2, 6],
    [3, 1], [3, 2], [3, 3], [3, 4], [3, 5], [3, 6],
    [4, 1], [4, 2], [4, 3], [4, 4], [4, 5], [4, 6],
    [5, 1], [5, 2], [5, 3], [5, 4], [5, 5], [5, 6],
    [6, 1], [6, 2], [6, 3], [6, 4], [6, 5], [6, 6],
]

UPPER_THRESHOLDS = {
    7: 0.13,
    2: 0.035,
    12: 0.035,
    3: 0.065,
    11: 0.065,
    4: 0.095,
    10: 0.095,
    5: 0.13,
    9: 0.13,
    6: 0.16,
    8: 0.16,
}

LOWER_THRESHOLDS = {
    7: 0.10,   # cap is 12%, natural share is 16.67%
    6: 0.12,   # target ~14.7%
    8: 0.12,
    5: 0.09,   # target ~11.7%
    9: 0.09,
}
def _default_dice_history_state():
    return {
        "total_rolls": 0,
        "counts": {str(k): 0 for k in range(2,13)},
        "last_sum": None,
    }


def _load_dice_history_state():
    state = _default_dice_history_state()
    if not DICE_JSON_PATH.exists():
        return state

    try:
        with open(DICE_JSON_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict):
            if isinstance(data.get("total_rolls"), int) and data["total_rolls"] >= 0:
                state["total_rolls"] = data["total_rolls"]
            raw_counts = data.get("counts")
            if isinstance(raw_counts, dict):
                for k in range(2,13):
                    val = raw_counts.get(str(k), raw_counts.get(k, 0))
                    if isinstance(val, int) and val >= 0:
                        state["counts"][str(k)] = val
            if isinstance(data.get("last_sum"), int) or data.get("last_sum") is None:
                state["last_sum"] = data.get("last_sum")
    except (json.JSONDecodeError, OSError):
        return _default_dice_history_state()

    return state


def _pct(counts, value, total_rolls):
    """Fraction of total rolls that landed on `value`."""
    return counts.get(str(value), 0) / total_rolls


def _should_reroll(roll_sum, total_rolls, counts):
    """
    After the first 10 rolls:
    - Upper caps: if the candidate sum has an upper threshold and its current
      share exceeds it, reroll.
    - Lower floors: if any sum with a lower threshold is under its floor,
      reroll candidates that are not themselves floor-protected sums, to
      increase the odds of landing on an under-represented one.
    """
    if total_rolls < 10:
        return False

    # Upper caps: applies to any sum that has a threshold defined
    upper = UPPER_THRESHOLDS.get(roll_sum)
    if upper is not None and _pct(counts, roll_sum, total_rolls) > upper:
        return True

    # Lower floors: if any floored sum is under-represented, push away from
    # candidates that aren't floored sums
    if roll_sum not in LOWER_THRESHOLDS:
        for value, floor in LOWER_THRESHOLDS.items():
            if _pct(counts, value, total_rolls) < floor:
                return True

    return False
    

def generate_dice_distribution(exact=True):
    """
    Generates 144 pairs of dice rolls (each number 1-6).
    Guarantees that no two adjacent rolls have the same combined sum (no back-to-back repeats).

    :param exact: bool. If True, returns a perfect theoretical distribution.
                         If False, adds a subtle margin of error (approx 12.5% variation).
    :return: list of 144 [d1, d2] lists for JSON serialization compatibility.
    """
    base_outcomes = [(d1, d2) for d1 in range(1, 7) for d2 in range(1, 7)]
    pool = base_outcomes * 4

    if not exact:
        error_rate = 0.125
        num_to_replace = int(144 * error_rate)
        indices_to_replace = random.sample(range(144), num_to_replace)
        for idx in indices_to_replace:
            pool[idx] = (random.randint(1, 6), random.randint(1, 6))

    random.shuffle(pool)
    random.shuffle(pool)

    n = len(pool)
    for _ in range(5):
        for i in range(1, n):
            if sum(pool[i]) == sum(pool[i - 1]):
                swapped = False
                for j in range(i + 1, n):
                    if sum(pool[j]) != sum(pool[i - 1]) and (j + 1 >= n or sum(pool[j]) != sum(pool[j + 1])):
                        pool[i], pool[j] = pool[j], pool[i]
                        swapped = True
                        break
                if not swapped:
                    for j in range(i - 2, -1, -1):
                        if sum(pool[j]) != sum(pool[i]) and sum(pool[j + 1]) != sum(pool[i]) and sum(pool[j]) != sum(pool[i - 1]):
                            pool[i], pool[j] = pool[j], pool[i]
                            break

    return [[d1, d2] for d1, d2 in pool]


def _write_dice_pool_atomic(pool):
    DICE_JSON_PATH.parent.mkdir(parents=True, exist_ok=True)
    temp_path = DICE_JSON_PATH.with_suffix(".json.tmp")
    with open(temp_path, "w", encoding="utf-8") as f:
        json.dump(pool, f)
    os.replace(temp_path, DICE_JSON_PATH)

def reset_dice_history():
    with DICE_JSON_LOCK:
        _write_dice_pool_atomic({
            "total_rolls": 36,
            "counts": {str(value): 6 - abs(7 - value) for value in range(2, 13)},
            "last_sum": 7,
        })

def generate_dice_distribution4(n=3):
    """
    Thread-safely reads a dice pair list from /data/catan/dice.json,
    generates a new shuffled sequence if empty, pops one [d1, d2] pair,
    writes the remaining list back to disk, and returns the popped pair.
    """
    with DICE_JSON_LOCK:
        pool = []
        if DICE_JSON_PATH.exists():
            try:
                with open(DICE_JSON_PATH, "r", encoding="utf-8") as f:
                    data = json.load(f)
                if isinstance(data, list):
                    pool = data
            except (json.JSONDecodeError, OSError):
                pool = []

        if not pool:
            pool = [pair[:] for pair in HARDCODED_36] * n
            random.shuffle(pool)
            random.shuffle(pool)

        pair = pool.pop()
        _write_dice_pool_atomic(pool)
        return pair


def _pop_soft_avoid_same_sum(pool, last_sum=None, avoid_prob=0.75):
    """
    Pops a pair from `pool`, softly avoiding back-to-back identical dice sums
    with probability `avoid_prob` while still allowing repeats for uncertainty.
    """
    if not pool:
        return None
    if last_sum is None or len(pool) == 1:
        return pool.pop()

    # Check from the end of the shuffled pool (standard pop() behavior)
    for idx in range(len(pool) - 1, -1, -1):
        candidate = pool[idx]
        candidate_sum = candidate[0] + candidate[1]
        if candidate_sum == last_sum and random.random() < avoid_prob:
            continue
        return pool.pop(idx)

    # Fallback if we skipped every item
    return pool.pop()


def generate_dice_distribution3(n=3, avoid_prob=0.75):
    """
    Thread-safely reads a dice pair list from /data/catan/dice.json,
    generates a new shuffled sequence if empty, softly avoids repeating
    the previous roll's sum, writes the remaining list back to disk,
    and returns [d1, d2].
    """
    with DICE_JSON_LOCK:
        pool = []
        last_sum = None

        if DICE_JSON_PATH.exists():
            try:
                with open(DICE_JSON_PATH, "r", encoding="utf-8") as f:
                    data = json.load(f)
                # Supports either a plain list [...] or {"pool": [...], "last_sum": int|None}
                if isinstance(data, dict):
                    if isinstance(data.get("pool"), list):
                        pool = data["pool"]
                    if isinstance(data.get("last_sum"), int):
                        last_sum = data["last_sum"]
                elif isinstance(data, list):
                    pool = data
            except (json.JSONDecodeError, OSError):
                pool = []

        if not pool:
            pool = [pair[:] for pair in HARDCODED_36] * n
            random.shuffle(pool)

        pair = _pop_soft_avoid_same_sum(pool, last_sum=last_sum, avoid_prob=avoid_prob)
        new_last_sum = pair[0] + pair[1] if pair is not None else None

        _write_dice_pool_atomic({"pool": pool, "last_sum": new_last_sum})
        return pair
        
def generate_dice_dist_with_past_history(max_rerolls=10):
    """
    Thread-safely generates a [d1, d2] dice pair while tracking total rolls
    and counts for [2, 6, 7, 8, 12] in /data/catan/dice.json.
    After 10 rolls, reruns generation if the candidate sum crosses its threshold.
    Updates total_rolls, counts, and last_sum with the final result.
    """
    with DICE_JSON_LOCK:
        history = _load_dice_history_state()
        total_rolls = history["total_rolls"]
        counts = history["counts"]
        last_sum = history["last_sum"]

        pair = [secrets.randbelow(6) + 1, secrets.randbelow(6) + 1]
        for _ in range(max_rerolls):
            candidate_sum = pair[0] + pair[1]
            if last_sum != candidate_sum and not _should_reroll(candidate_sum, total_rolls, counts):
                break
            pair = [secrets.randbelow(6) + 1, secrets.randbelow(6) + 1]

        final_sum = pair[0] + pair[1]
        total_rolls += 1
        if final_sum in range(2,13):
            counts[str(final_sum)] = counts.get(str(final_sum), 0) + 1

        updated_state = {
            "total_rolls": total_rolls,
            "counts": counts,
            "last_sum": final_sum,
        }
        _write_dice_pool_atomic(updated_state)
        return pair

    
def roll_number_dice(state, alg=4):
    if alg == 1:
        return [secrets.randbelow(6) + 1, secrets.randbelow(6) + 1]
    elif alg == 2:
        pool = state.get("_numberDicePool")
        if not pool:
            pool = generate_dice_distribution(exact=True)
            state["_numberDicePool"] = pool
        return pool.pop()
    elif alg ==3:
        return [secrets.randbelow(6) + 1, secrets.randbelow(6) + 1]
    elif alg == 4:
        return generate_dice_dist_with_past_history()
    elif alg == 5:
        return generate_dice_distribution3(n=2, avoid_prob=0.75)

if __name__ == "__main__":
    num_rolls = 100
    theoretical_probs = {
        2: 1 / 36, 3: 2 / 36, 4: 3 / 36, 5: 4 / 36, 6: 5 / 36, 7: 6 / 36,
        8: 5 / 36, 9: 4 / 36, 10: 3 / 36, 11: 2 / 36, 12: 1 / 36,
    }

    # Optional: start clean for a repeatable 100-roll test
    if DICE_JSON_PATH.exists():
        DICE_JSON_PATH.unlink()

    sums = []
    for i in range(1, num_rolls + 1):
        pair = roll_number_dice(None)
        roll_sum = pair[0] + pair[1]
        sums.append(roll_sum)
        print(f"Roll {i:3d}: [{pair[0]}, {pair[1]}] -> sum = {roll_sum}")

    counts = Counter(sums)
    adjacent_repeats = sum(1 for i in range(1, len(sums)) if sums[i] == sums[i - 1])

    print("\n=== Probability Distribution (100 Rolls) ===")
    print("Sum | Count | Observed % | Expected % | Diff")
    print("----+-------+------------+------------+--------")
    for s in [2,12,3,11,4,10,5,9,6,8,7]:
        c = counts.get(s, 0)
        obs_pct = (c / num_rolls) * 100
        exp_pct = theoretical_probs[s] * 100
        diff = obs_pct - exp_pct
        print(f"{s:3d} | {c:5d} | {obs_pct:9.2f}% | {exp_pct:9.2f}% | {diff:+6.2f}%")

    print(f"\nAdjacent same-sum rolls: {adjacent_repeats}")

    if DICE_JSON_PATH.exists():
        with open(DICE_JSON_PATH, "r", encoding="utf-8") as f:
            print("Saved dice.json:", json.load(f))
