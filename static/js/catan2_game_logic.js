const canvas = document.getElementById('catanBoard');
const ctx = canvas.getContext('2d');
const messageBox = document.getElementById('messageBox');

const isGamePage = window.location.pathname === '/catan/2/game';
const isPlayerPage = window.location.pathname.startsWith('/catan/2/player/');
const CATAN_DEBUG_BUILD = 6;
const CATAN_DEBUG_ALERTS = false;
if (isPlayerPage && CATAN_DEBUG_ALERTS) {
    alert(`DEBUG BUILD ${CATAN_DEBUG_BUILD}: ${window.CATAN_DEBUG_FORCE_ROLL_SEVEN ? 'forced dice total is 7' : window.CATAN_USE_BALANCED_DICE_POOL ? 'balanced 72-roll dice pool enabled' : 'independent random dice enabled'}.`);
}
if (isPlayerPage && messageBox.parentElement !== document.body) {
    document.body.appendChild(messageBox);
}
if (isGamePage) {
    const desktopLayout = window.matchMedia('(min-width: 901px)');
    const diceRollSection = document.querySelector('.dice-roll-section');
    const diceRollDesktopSlot = document.getElementById('diceRollDesktopSlot');
    const diceRollMobileSlot = document.querySelector('.c2-game-heading');
    const updateGameLayout = () => {
        if (desktopLayout.matches) {
            diceRollDesktopSlot.append(diceRollSection);
        } else {
            diceRollMobileSlot.append(diceRollSection);
        }
        window.requestAnimationFrame(() => resizeCanvas());
    };
    updateGameLayout();
    desktopLayout.addEventListener('change', updateGameLayout);

    const viewButtons = document.querySelectorAll('.c2-game-mobile-tabs [data-game-view]');
    viewButtons.forEach(button => {
        button.addEventListener('click', () => {
            document.body.dataset.gameView = button.dataset.gameView;
            viewButtons.forEach(viewButton => {
                viewButton.setAttribute('aria-pressed', String(viewButton === button));
            });
            if (button.dataset.gameView === 'map') resizeCanvas();
        });
    });
}

const PLAYER_ID = isPlayerPage && window.PLAYER_ID ? 'player' + window.PLAYER_ID : null;
let gameRobberMoveSelected = false;
let gameRobberMovePending = false;

function shortPlayerName(name) {
    return Array.from(String(name || '').trim()).slice(0, 5).join('');
}

function isActiveCatanPlayer(playerId) {
    const name = String(allPlayersData[playerId]?.playerName || '').trim();
    return Boolean(name) && !/^(player|playe$)/i.test(name);
}

function getSetupAction(index = Number(allPlayersData._setupIndex) || 0, includeCompleted = false) {
    if (allPlayersData._turnPhase !== 'setup' && !(includeCompleted && allPlayersData._setupUndoOpen)) return null;
    const order = allPlayersData._turnOrder || [];
    if (!order.length || index < 0 || index >= order.length * 4) return null;
    const cityStage = index >= order.length * 2;
    const stageOrder = cityStage ? [...order].reverse() : order;
    const pair = Math.floor((index % (order.length * 2)) / 2);
    return { player: stageOrder[pair], piece: index % 2 ? 'road' : cityStage ? 'city' : 'house', stage: cityStage ? 'city' : 'house' };
}

function getSetupUndoAction() {
    const index = Number(allPlayersData._setupIndex) || 0;
    return index > 0 ? getSetupAction(index - 1, true) : null;
}

let setupPlacementPending = false;
let setupControlsActive = false;

function updateSetupControls() {
    if (!isPlayerPage) return;
    const step = getSetupAction();
    const isSetup = Boolean(step);
    document.querySelectorAll('.c2-progress-books-section, .player-controls, .player-decks-section').forEach(section => {
        section.inert = isSetup;
        section.classList.toggle('c2-setup-disabled', isSetup);
    });
    document.querySelectorAll('#player-tool-select .btn-tool').forEach(button => {
        button.disabled = Boolean(knightMenuToolbarState) || (isSetup
            ? setupPlacementPending || step.player !== PLAYER_ID || button.dataset.tool !== step.piece
            : !isMyActiveTurn());
        button.classList.toggle('selected', !button.disabled && (isSetup || button.dataset.tool === selectedPlayerTool));
    });
    if (!isSetup && !isMyActiveTurn()) selectedPlayerTool = null;
    setupControlsActive = isSetup;
    if (isSetup) {
        selectedPlayerTool = step.player === PLAYER_ID ? step.piece : null;
        selectedHandCards = [];
        pendingResourceCards = [];
        document.getElementById('resourceSelectionTray').hidden = true;
        document.getElementById('selectedCardCount').textContent = '0';
    }
    updateUndoButton();
}

async function placeSetupPiece(mouseX, mouseY, threshold) {
    const step = getSetupAction();
    if (!step || setupPlacementPending) return;
    if (step.player !== PLAYER_ID) {

        return;
    }
    const junction = step.piece === 'road' ? null : getClosestJunction(mouseX, mouseY, threshold);
    const edge = step.piece === 'road' ? getClosestEdge(mouseX, mouseY, threshold, true) : null;
    console.log('[DEBUG CLIENT SETUP] Click at:', { mouseX, mouseY, threshold, junctionFound: junction, edgeFound: edge, allJunctionsCount: allJunctions.length });
    if (!junction && !edge) {
        showMessage(step.piece === 'road' ? 'Choose an edge beside your new house or city.' : 'Choose an empty intersection.', 'error');
        return;
    }
    setupPlacementPending = true;
    updateSetupControls();
    try {
        const response = await fetch('/catan2/setup_piece', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ player_id: PLAYER_ID, piece: step.piece, junction_id: junction?.id, edge_id: edge?.id })
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.message || 'Could not place the setup piece.');
        selectedPlayerTool = null;
        selectedRoadStartJunction = null;
        await loadAllStatesFromBackend();
        updatePlayerUI();
    } catch (error) {
        showMessage(error.message, 'error');
    } finally {
        setupPlacementPending = false;
        updateSetupControls();
    }
}

let loadedResourceImages = {};
let boardTiles = [];
let boardEditingAllowed = document.body.dataset.boardEditable === 'true';
let mapZoomLevel = 1;
let selectedHandCards  = [];
let pendingResourceCards = [];
let diceAnimationInterval = null;
let diceAnimationTimeout = null;
let diceOverlayHideTimeout = null;
let diceRollInProgress = false;
let diceHighlightVisible = false;
let diceResultDismissedForRoll = true;

const socket = io();
const STARTING_HAND = [];
let init_player_data = {
    'player1': { playerName: 'Player 1', hand: [...STARTING_HAND], roads: [], structures: [], history: [],longestroad: 0,largestarmy:0,knightplayed:0,merchant:0,victory_point:0,score:0 },
    'player2': { playerName: 'Player 2', hand: [...STARTING_HAND], roads: [], structures: [], history: [],longestroad: 0,largestarmy:0,knightplayed:0,merchant:0,victory_point:0,score:0 },
    'player3': { playerName: 'Player 3', hand: [...STARTING_HAND], roads: [], structures: [], history: [],longestroad: 0,largestarmy:0,knightplayed:0,merchant:0,victory_point:0,score:0 },
    'player4': { playerName: 'Player 4', hand: [...STARTING_HAND], roads: [], structures: [], history: [],longestroad: 0,largestarmy:0,knightplayed:0,merchant:0,victory_point:0,score:0 },
    'robber':{q:100,r:100},
    merchant: { q: 100, r: 100, owner: null },
    barbarianShipPosition: 0,
    lastDiceRoll: null,
    vpAwardLog: [],
    activityLog: [],
    metropolisOwners: { trade: null, politics: null, science: null }
}; 
let allPlayersData = init_player_data;
allPlayersData._turnOrder = [];
allPlayersData._currentTurnPlayerId = null;
allPlayersData._turnRolled = false;
allPlayersData._robberMoveAvailable = false;
allPlayersData._robberMovePlayerId = null;

const BARBARIAN_TRACK_CIRCLE_CENTERS = [
    { x: 84.7, y: 13.4 },
    { x: 56.7, y: 13.4 },
    { x: 28.0, y: 21.2 },
    { x: 43.3, y: 38.8 },
    { x: 62.5, y: 58.6 },
    { x: 73.8, y: 81.1 },
    { x: 44.5, y: 86.1 },
    { x: 14.4, y: 86.1 }
];

function updateBarbarianShipPosition() {
    const ship = document.getElementById('barbarianShip');
    if (!ship || !isGamePage) return;

    const position = Math.max(0, Math.min(7, Number(allPlayersData.barbarianShipPosition) || 0));
    const center = BARBARIAN_TRACK_CIRCLE_CENTERS[position];
    ship.style.left = `${center.x}%`;
    ship.style.top = `${center.y}%`;
    ship.title = `Barbarian ship on space ${position + 1} of 8`;
}

let shipMoveInProgress = false;
async function moveBarbarianShip(direction) {
    if (shipMoveInProgress) return;
    shipMoveInProgress = true;
    try {
        const response = await fetch('/catan2/load_play_state');
        const result = await response.json();
        if (!response.ok || result.status !== 'success') throw new Error(result.message || 'Could not load game state');
        const state = result.play_state;
        const position = Math.max(0, Math.min(7, Number(state.barbarianShipPosition) || 0));
        const nextPosition = (position + (direction === 'forward' ? 1 : 7)) % BARBARIAN_TRACK_CIRCLE_CENTERS.length;
        state.barbarianShipPosition = nextPosition;
        if (nextPosition === BARBARIAN_TRACK_CIRCLE_CENTERS.length - 1 && direction === 'forward') {
            let totalCities = 0;
            const activeByPlayer = {};
            ['player1', 'player2', 'player3', 'player4'].forEach(pid => {
                const p = state[pid];
                if (!p || !Array.isArray(p.structures)) return;
                let strength = 0;
                p.structures.forEach(s => {
                    if (s.type === 'city') totalCities++;
                    else if (s.type === 'knight' && s.active === true) {
                        strength += Math.max(1, Math.min(3, Number(s.knightLevel) || 1));
                    }
                });
                activeByPlayer[pid] = strength;
            });
            const totalActive = Object.values(activeByPlayer).reduce((a, b) => a + b, 0);
            if (totalActive >= totalCities && totalActive > 0) {
                const maxStr = Math.max(0, ...Object.values(activeByPlayer));
                const leaders = Object.keys(activeByPlayer).filter(pid => activeByPlayer[pid] === maxStr && maxStr > 0);
                if (leaders.length === 1) {
                    const winnerId = leaders[0];
                    const winner = state[winnerId];
                    winner.victory_point = (Number(winner.victory_point) || 0) + 1;
                    const awardLog = Array.isArray(state.vpAwardLog) ? state.vpAwardLog : [];
                    awardLog.push({
                        type: 'defender',
                        playerId: winnerId,
                        playerName: winner.playerName || winnerId
                    });
                    state.vpAwardLog = awardLog;
                    socket.emit('catan2_game_action_log', {
                        pid: winnerId,
                        message: `defended Catan (${totalActive} vs ${totalCities}) and gained +1 VP!`
                    });
                }
            }
            Object.entries(state).forEach(([playerId, player]) => {
                if (!playerId.startsWith('player') || !player || !Array.isArray(player.structures)) return;
                player.structures.forEach(structure => {
                    if (structure.type === 'knight') structure.active = false;
                });
            });
        }

        allPlayersData.barbarianShipPosition = nextPosition;
        updateBarbarianShipPosition();
        const saveResponse = await fetch('/catan2/save_play_state', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(state)
        });
        const saveResult = await saveResponse.json();
        if (!saveResponse.ok || saveResult.status !== 'success') throw new Error(saveResult.message || 'Could not save ship position');
    } catch (error) {
        showMessage(`Could not move barbarian ship: ${error.message}`, 'error');
    } finally {
        await loadAllPlayerStatesFromBackend();
        updateBarbarianShipPosition();
        shipMoveInProgress = false;
    }
}

document.getElementById('advanceBarbarianShip')?.addEventListener('click', () => {
    moveBarbarianShip('forward');
});
document.getElementById('retreatBarbarianShip')?.addEventListener('click', () => {
    moveBarbarianShip('backward');
});

const CARD_COSTS = {
    'road': { 'wood': 1, 'brick': 1 },
    'house': { 'wood': 1, 'brick': 1, 'sheep': 1, 'hay': 1 },
    'city': { 'rock': 3, 'hay': 2 },
    'wall': { 'brick': 2 },
    'knight': { 'rock': 1, 'sheep': 1 }
};
const PLAYER_PIECE_LIMITS = { house: 5, city: 4, road: 15 };
const PROGRESS_BOOK_COMMODITIES = { trade: 'cloth', politics: 'coin', science: 'paper' };
const PROGRESS_CARD_PASSIVE_CARDS = new Set(['victory_point', 'printer', 'constitution']);
const PROGRESS_CARD_ACTION_HANDLERS = {
    master_merchant: handleMasterMerchantProgressCard,
    trade_monopoly: handleTradeMonopolyProgressCard,
    resource_monopoly: handleResourceMonopolyProgressCard,
    bishop: handleBishopProgressCard,
    diplomat: handleDiplomatProgressCard,
    warlord: handleWarlordProgressCard,
    spy: handleSpyProgressCard,
    deserter: handleDeserterProgressCard,
    alchemist: handleAlchemistProgressCard,
    inventor: handleInventorProgressCard,
    road_building: handleRoadBuildingProgressCard,
    crane: handleCraneProgressCard,
    mining: handleMiningProgressCard,
    irrigation: handleIrrigationProgressCard,
    medicine: handleMedicineProgressCard,
    engineer: handleEngineerProgressCard,
    smith: handleSmithProgressCard,
    
};
const KNIGHT_LEVEL_NAMES = ['', 'basic', 'strong', 'mighty'];
const INVENTOR_LOCKED_NUMBERS = new Set([2, 6, 8, 12]);
let diplomatActive = false;
let pendingDeserterLevel = null;
let pendingDeserterActive = false;
let deserterModalUpdateHook = null;
let inventorFirstTile = null;
let inventorRequestPending = false;
let progressCardUndoPending = false;

function formatCardName(cardName) {
    return String(cardName).replaceAll('_', ' ').replace(/\b\w/g, character => character.toUpperCase());
}

function getOpponentChoices(includePlayer, isSpyCard = false) {
    return Object.keys(allPlayersData)
        .filter(playerId => playerId.startsWith('player') && playerId !== PLAYER_ID && allPlayersData[playerId])
        .filter(isActiveCatanPlayer)
        .filter(playerId => includePlayer(allPlayersData[playerId]))
        .map(playerId => {
            const opponent = allPlayersData[playerId];
            const name = opponent.playerName || playerId;
            const vp = Number(opponent.score) || 0;
            const progressCount = (opponent.citiesAndKnights?.progressCards || []).length;
            
            // Format: "Atiq 3 (4)" for Spy; otherwise standard "Atiq (3 VP)"
            const label = isSpyCard 
                ? `${name} ${vp} (${progressCount})` 
                : `${name} (${vp} VP)`;
            return { value: playerId, label: label };
        });
}


function getProgressCardActionConfig(cardName) {
    const displayName = formatCardName(cardName);
    const player = allPlayersData[PLAYER_ID];
    const myScore = Number(player?.score) || 0;
    const unavailable = message => ({ title: displayName, message, choices: [], confirmLabel: 'OK', unavailable: true });

    if (['resource_monopoly', 'trade_monopoly'].includes(cardName)
        && allPlayersData._currentTurnPlayerId !== PLAYER_ID) {
        const currentPlayer = allPlayersData[allPlayersData._currentTurnPlayerId]?.playerName || 'another player';
        return unavailable(`It is ${currentPlayer}'s turn. Play ${displayName} on your own turn to collect the selected cards automatically.`);
    }

    // 1. Master Merchant: pick an opponent with >= victory points
    if (cardName === 'master_merchant') {
        const choices = getOpponentChoices(opponent => (Number(opponent.score) || 0) >= myScore);
        const hasOpponents = choices.length > 0;

        return {
            title: formatCardName(cardName),
            message: hasOpponents
                ? 'Choose an opponent with equal or more victory points to view their hand:'
                : 'No opponent has equal or more victory points than you.',
            choices: choices,
            disabledPlay: !hasOpponents
        };
    }

    // 2. Trade Monopoly: choose 1 commodity (paper, coin, or cloth)
    if (cardName === 'trade_monopoly') {
        return {
            title: formatCardName(cardName),
            message: 'Name 1 commodity. Each opponent who has it must give you 1 card (hands are not revealed):',
            choices: ['paper', 'coin', 'cloth'].map(value => ({
                value,
                label: formatCardName(value),
                image: `/static/images/catan/${value}.webp`
            }))
        };
    }


    if (cardName === 'spy') {
        // Pass isSpyCard = true to trigger the "Name VP (Cards)" format
        const choices = getOpponentChoices(() => true, true);
        return choices.length
            ? { title: displayName, message: 'Choose a player to see their Progress Cards.', choices }
            : unavailable('No opponents in the game.');
    }

    if (cardName === 'resource_monopoly') {
        return {
            title: displayName,
            message: 'Take up to 2 selected resources from each opponent.',
            choices: ['wood', 'brick', 'rock', 'sheep', 'hay'].map(value => ({ value, label: formatCardName(value), image: `/static/images/catan/${value}.webp` }))
        };
    }
    
    if (cardName === 'medicine') {
        const hand = player?.hand || [];
        const rockCount = hand.filter(c => c === 'rock' || c === 'ore').length;
        const hayCount = hand.filter(c => c === 'hay' || c === 'grain').length;
        const hasHouseToUpgrade = (player?.structures || []).some(s => s.type === 'house');
        const hasCitiesLeft = (player?.structures || []).filter(s => s.type === 'city').length < PLAYER_PIECE_LIMITS.city;

        if (!hasHouseToUpgrade) {
            return unavailable('You have no settlements to upgrade to a city.');
        }
        if (!hasCitiesLeft) {
            return unavailable('You have already placed all 4 cities.');
        }
        if (rockCount < 2 || hayCount < 1) {
            return {
                title: displayName,
                message: `You need at least 2 rock and 1 hay to use Medicine. You have ${rockCount} rock and ${hayCount} hay.`,
                choices: [],
                disabledPlay: true
            };
        }
        return {
            title: displayName,
            message: 'Upgrade a settlement to a city for 2 rock and 1 hay instead of 3 rock and 2 hay.',
            choices: []
        };
    }
    if (cardName === 'deserter') {
        const opponentsWithKnights = getOpponentChoices(opponent =>
            (opponent.structures || []).some(structure => structure.type === 'knight')
        );
        if (opponentsWithKnights.length === 0) {
            return {
                title: displayName,
                message: 'No opponent currently has a knight on the board.',
                choices: [],
                disabledPlay: true
            };
        }
        return {
            title: displayName,
            message: 'Play Deserter, then verbally ask an opponent to remove one of their knights. You will place a free knight of the same level and activation.',
            choices: []
        };
    }
        if (cardName === 'diplomat') {
        const hasAnyOpenRoad = Object.keys(allPlayersData).some(pId =>
            pId.startsWith('player') &&
            (allPlayersData[pId]?.roads || []).some(r => isOpenRoad(r, pId))
        );
        if (!hasAnyOpenRoad) {
            return {
                title: displayName,
                message: 'There are currently no open roads on the board.',
                choices: [],
                disabledPlay: true
            };
        }
        return {
            title: displayName,
            message: 'Play Diplomat, then click any open road on the board (remove an opponent\'s open road, or move/delete your own open road).',
            choices: []
        };
    }

    if (cardName === 'smith') {
        const levelCounts = updatePlayerKnightLevelCounts(player);
        const knights = (player?.structures || []).filter(structure => structure.type === 'knight');
        const upgradableKnights = knights.filter(knight => {
            const level = Math.max(1, Math.min(3, Number(knight.knightLevel) || 1));
            return !getKnightLevelUpBlockReason(player, level, levelCounts);
        });
        if (upgradableKnights.length === 0) {
            return {
                title: displayName,
                message: knights.length === 0
                    ? 'You have no knights on the board to promote.'
                    : 'None of your knights can be promoted right now (check level limits or Politics level 3 requirement).',
                choices: [],
                disabledPlay: true
            };
        }
        return {
            title: displayName,
            message: `Promote up to ${Math.min(2, upgradableKnights.length)} of your knights by 1 level each for free.`,
            choices: []
        };
    }
    if (cardName === 'alchemist') {
        if (allPlayersData._currentTurnPlayerId !== PLAYER_ID || allPlayersData._turnRolled === true) {
            return unavailable('Alchemist must be played on your turn before rolling the dice.');
        }
        const dieChoices = [1, 2, 3, 4, 5, 6].map(value => ({ value, label: String(value) }));
        return {
            title: displayName,
            message: 'Choose the numbers for your next roll.',
            groups: [
                { name: 'red', label: 'Red die', choices: dieChoices, className: 'c2-die-choice-red' },
                { name: 'yellow', label: 'Yellow die', choices: dieChoices, className: 'c2-die-choice-yellow' }
            ]
        };
    }
    
    return { title: displayName, message: '', choices: [] };
}
function showProgressCardActionModal(config, cardName) {
    const modal = document.getElementById('progressCardActionModal');
    const title = document.getElementById('progressCardActionTitle');
    const message = document.getElementById('progressCardActionMessage');
    const choicesContainer = document.getElementById('progressCardActionChoices');
    const notesDisplay = document.getElementById('progressCardActionNotes');
    const confirmButton = document.getElementById('confirmProgressCardAction');
    const dropButton = document.getElementById('dropProgressCardAction');
    const cancelButton = document.getElementById('cancelProgressCardAction');

    const groups = config.groups || [{ name: null, label: '', choices: config.choices || [], pickLimit: config.pickLimit || 1 }];
    const selections = groups.map(() => []);
    const requiredCount = group => Math.min(group.pickLimit || 1, group.choices.filter(choice => !choice.disabled).length);

    const refreshConfirm = () => {
        const meetsChoices = !groups.some((group, index) => selections[index].length < requiredCount(group));
        confirmButton.disabled = !isMyTurn || Boolean(config.disabledPlay) || !meetsChoices;
    };

    title.textContent = config.title;
    message.textContent = config.message;
    message.hidden = !config.message;

    // Show card picture on the left and description on the right
    const cardImage = document.getElementById('progressCardActionImage');
    const modalBody = document.getElementById('progressCardModalBody');
    if (cardImage) {
        if (cardName) {
            cardImage.src = resolveProgressCardImageUrl(cardName);
            cardImage.alt = formatCardName(cardName);
            cardImage.hidden = false;
            modalBody?.classList.remove('no-card-image');
        } else {
            cardImage.src = '';
            cardImage.hidden = true;
            modalBody?.classList.add('no-card-image');
        }
    }

    const note = window.CATAN2_PROGRESS_CARD_NOTES?.[cardName] || '';
    notesDisplay.textContent = note;
    notesDisplay.hidden = !note;


    confirmButton.textContent = 'Play';
    confirmButton.disabled = Boolean(config.disabledPlay) || (config.choices && config.choices.length === 0);
    confirmButton.hidden = false;
    const isMyTurn = allPlayersData._gameStarted !== false &&
                     allPlayersData._currentTurnPlayerId === PLAYER_ID &&
                     allPlayersData._turnPhase !== 'setup';

    // Disable "Play" if it's not your turn, or if action config disabled it
    confirmButton.disabled = !isMyTurn || Boolean(config.disabledPlay);
    if (!isMyTurn) {
        confirmButton.title = 'You can only play progress cards on your turn.';
    } else {
        confirmButton.title = 'Play this progress card';
    }
    
    if (dropButton) 
    {
        dropButton.disabled = false;
        dropButton.hidden = false;
    }
    if (cancelButton) {
        cancelButton.hidden = false;
        cancelButton.disabled = false;
    }
    choicesContainer.replaceChildren();

    groups.forEach((group, groupIndex) => {
        if (group.label) {
            const heading = document.createElement('p');
            heading.className = 'c2-progress-action-group-label';
            heading.textContent = group.label;
            choicesContainer.appendChild(heading);
        }
        const groupElement = document.createElement('div');
        groupElement.className = `c2-progress-action-group ${group.className || ''}`.trim();
        const buttons = group.choices.map(choice => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'c2-progress-action-choice';
            button.disabled = Boolean(choice.disabled);
            if (choice.title) button.title = choice.title;
            if (choice.image) {
                const image = document.createElement('img');
                image.src = choice.image;
                image.alt = '';
                button.appendChild(image);
            }
            const label = document.createElement('span');
            label.textContent = choice.label;
            button.appendChild(label);
            button.addEventListener('click', () => {
                const selected = selections[groupIndex].filter(value => value !== choice.value);
                selected.push(choice.value);
                selections[groupIndex] = selected.slice(-(group.pickLimit || 1));
                buttons.forEach(({ element, value }) => element.classList.toggle('selected', selections[groupIndex].includes(value)));
                refreshConfirm();
            });
            groupElement.appendChild(button);
            return { element: button, value: choice.value };
        });
        choicesContainer.appendChild(groupElement);
    });

    refreshConfirm();

    return new Promise(resolve => {
        const cleanup = (action) => {
            modal.classList.add('hidden');
            confirmButton.removeEventListener('click', onPlay);
            dropButton?.removeEventListener('click', onDrop);
            cancelButton?.removeEventListener('click', onCancel);

            const choice = config.groups
                ? Object.fromEntries(groups.map((group, index) => [group.name, selections[index][0]]))
                : (config.pickLimit || 1) > 1 ? selections[0] : selections[0][0] ?? null;

            resolve({ action, choice });
        };

        const onPlay = () => cleanup('play');
        const onDrop = () => cleanup('drop');
        const onCancel = () => cleanup('cancel');

        confirmButton.addEventListener('click', onPlay);
        dropButton?.addEventListener('click', onDrop);
        cancelButton?.addEventListener('click', onCancel);

        modal.classList.remove('hidden');
    });
}



function announceProgressCardPlay(playerId, cardName, detail, logMessage, target) {
    const displayName = formatCardName(cardName);
    const playedLine = `played ${cardName}`;
    if (logMessage?.startsWith(playedLine)) {
        socket.emit('catan2_game_action_log', { pid: playerId, message: logMessage });
    } else {
        socket.emit('catan2_game_action_log', { pid: playerId, message: playedLine });
        if (logMessage) socket.emit('catan2_game_action_log', { pid: playerId, message: logMessage });
    }
    socket.emit('catan2_progress_card_played', { pid: playerId, card: cardName, target: target || null });
    //showMessage(`${displayName} played.${detail ? ` ${detail}` : ''}`);
}

function removeOwnProgressCard(cardName) {
    const progressCards = allPlayersData[PLAYER_ID].citiesAndKnights.progressCards;
    const cardIndex = progressCards.indexOf(cardName);
    if (cardIndex >= 0) progressCards.splice(cardIndex, 1);
}

async function finishProgressCardPlay(cardName, detail, logMessage, target) {
    announceProgressCardPlay(PLAYER_ID, cardName, detail, logMessage, target);
    drawBoard();
    updatePlayerUI();
    await saveAllPlayerStatesToBackend();
}

async function playSimpleProgressCard(cardName, detail, logMessage, target) {
    savePlayerStateToHistory();
    removeOwnProgressCard(cardName);
    await finishProgressCardPlay(cardName, detail, logMessage, target);
}

async function handleRoadBuildingProgressCard({ cardName }) {
    if (allPlayersData._currentTurnPlayerId !== PLAYER_ID || allPlayersData._turnPhase === 'setup'
        || !allPlayersData[PLAYER_ID].citiesAndKnights.progressCards.includes(cardName)) return;
    savePlayerStateToHistory();
    removeOwnProgressCard(cardName);
    allPlayersData._freeRoads = 2;
    allPlayersData._freeRoadsPlayerId = PLAYER_ID;
    selectProgressCardBoardTool('road', 'Place up to two roads for free this turn.');
    await finishProgressCardPlay(cardName, 'Your next two roads this turn are free.');
}

function selectProgressCardBoardTool(tool, prompt) {
    selectedPlayerTool = tool;
    document.querySelectorAll('#player-tool-select .btn-tool').forEach(button => button.classList.remove('selected'));
    showMessage(prompt);
    document.querySelector('.canvas-wrapper')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function handleMasterMerchantProgressCard({ choice }) {
    const opponentId = choice;
    const opponent = allPlayersData[opponentId];
    const opponentName = opponent?.playerName || opponentId;
    const opponentHand = opponent?.hand || [];

    if (opponentHand.length === 0) {
        showMessage(`${opponentName} has no cards in hand.`, 'error');
        return;
    }

    const pickCount = Math.min(2, opponentHand.length);

    // Open view of opponent's hand
    const selection = await showProgressCardActionModal({
        title: `${opponentName}'s Hand`,
        message: `Select ${pickCount} card(s) to take:`,
        choices: opponentHand.map((card, index) => ({
            value: index,
            label: formatCardName(card),
            image: `/static/images/catan/${card}.webp`
        })),
        pickLimit: pickCount,
        confirmLabel: 'Take cards'
    }, 'master_merchant');

    if (!selection || selection.action === 'cancel' || selection.action === 'drop') {
        return;
    }

    const chosenIndices = Array.isArray(selection.choice) ? selection.choice : [selection.choice];
    if (chosenIndices.length === 0 || chosenIndices[0] === null) {
        showMessage('Select the cards to take.', 'error');
        return;
    }

    savePlayerStateToHistory();

    // Deduct cards from opponent hand
    const sortedIndices = [...chosenIndices].sort((a, b) => b - a);
    const takenCards = [];
    for (const index of sortedIndices) {
        if (index >= 0 && index < opponentHand.length) {
            takenCards.push(opponentHand.splice(index, 1)[0]);
        }
    }

    // Add to current player's hand
    allPlayersData[PLAYER_ID].hand.push(...takenCards);

    removeOwnProgressCard('master_merchant');

    await finishProgressCardPlay(
        'master_merchant',
        `You took ${takenCards.map(formatCardName).join(' and ')} from ${opponentName}.`,
        `took ${takenCards.length} card(s) from ${opponentName}`,
        opponentName
    );
}


let monopolyRequestPending = false;

async function handleMonopolyProgressCard(choice, cardName) {
    if (monopolyRequestPending) return;
    if (!choice) {
        showMessage(`Choose a ${cardName === 'resource_monopoly' ? 'resource' : 'commodity'} first.`, 'error');
        return;
    }

    if (allPlayersData._currentTurnPlayerId !== PLAYER_ID) {

        return;
    }

    monopolyRequestPending = true;
    const selectionKey = cardName === 'resource_monopoly' ? 'resource' : 'commodity';

    try {
        const response = await fetch(`/catan2/progress_card/${cardName}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ player_id: PLAYER_ID, [selectionKey]: choice })
        });

        const result = await response.json();
        if (!response.ok || result.status !== 'success') {
            throw new Error(result.message || 'Could not play Monopoly.');
        }

        await refreshCatanState();
        showMessage(`${formatCardName(cardName)} played on ${formatCardName(choice)}.`);
    } catch (error) {
        showMessage(error.message, 'error');
    } finally {
        monopolyRequestPending = false;
    }
}

async function handleTradeMonopolyProgressCard({ choice }) {
    await handleMonopolyProgressCard(choice, 'trade_monopoly');
}

async function handleResourceMonopolyProgressCard({ choice }) {
    await handleMonopolyProgressCard(choice, 'resource_monopoly');
}




async function handleBishopProgressCard() {
    savePlayerStateToHistory();
    allPlayersData._robberMoveAvailable = true;
    allPlayersData._robberMovePlayerId = PLAYER_ID;
    allPlayersData._robberMoveMode = 'bishop';
    removeOwnProgressCard('bishop');
    await finishProgressCardPlay('bishop', 'Select the Robber tool, then click a hex to move the robber.');
}

async function handleDiplomatProgressCard() {
    diplomatActive = true;
    showMessage("Click an open road to move or remove it. Click outside or press Escape to cancel.", "info");
}


async function handleWarlordProgressCard() {
    savePlayerStateToHistory();
    const knights = (allPlayersData[PLAYER_ID].structures || []).filter(structure => structure.type === 'knight');
    knights.forEach(knight => {
        knight.active = true;
    });
    removeOwnProgressCard('warlord');
    await finishProgressCardPlay('warlord', `Activated ${knights.length} knight${knights.length === 1 ? '' : 's'} for free.`);
}

async function handleCraneProgressCard() {
    savePlayerStateToHistory();
    allPlayersData._craneActivePlayerId = PLAYER_ID; // Top-level flag, immune to normalization!
    removeOwnProgressCard('crane');
    await finishProgressCardPlay('crane', 'Crane played: Your next city improvement upgrade requires 1 less commodity.');
}
async function handleSmithProgressCard() {
    savePlayerStateToHistory();
    const player = allPlayersData[PLAYER_ID];
    if (!player.citiesAndKnights) player.citiesAndKnights = normalizeCitiesAndKnightsState();
    // Clear any previous per-knight smithPromoted flags when a new Smith card is played
    (player.structures || []).forEach(structure => {
        if (structure.type === 'knight') delete structure.smithPromoted;
    });
    player.citiesAndKnights.smithPromotionsRemaining = 2;
    allPlayersData._smithPromotionsRemaining = 2;
    allPlayersData._smithActivePlayerId = PLAYER_ID;
    removeOwnProgressCard('smith');
    await finishProgressCardPlay('smith', 'Smith active: Click up to 2 of your knights and tap Upgrade to promote each by 1 level for free.');
}


function getPlayerAdjacentHexCountByResource(playerId, resourceType) {
    const structures = (allPlayersData[playerId]?.structures || []).filter(
        structure => (structure.type === 'house' || structure.type === 'city') && structure.junction
    );
    const matchingTiles = new Set();
    structures.forEach(structure => {
        getTilesAdjacentToJunction(structure.junction).forEach(tile => {
            if (tile.type === resourceType) {
                matchingTiles.add(`${tile.q},${tile.r}`);
            }
        });
    });
    return matchingTiles.size;
}

async function handleMiningProgressCard() {
    savePlayerStateToHistory();
    const hexCount = getPlayerAdjacentHexCountByResource(PLAYER_ID, 'rock');
    const gained = hexCount * 2;
    for (let i = 0; i < gained; i++) {
        allPlayersData[PLAYER_ID].hand.push('rock');
    }
    removeOwnProgressCard('mining');
    if (gained > 0) {
        socket.emit('catan2_card_pick_log', {
            pid: PLAYER_ID,
            log: 'resource-pick',
            resources: { rock: gained },
            count: gained
        });
    }
    await finishProgressCardPlay(
        'mining',
        gained > 0 ? `Gained ${gained} rock from ${hexCount} adjacent mountain hex${hexCount === 1 ? '' : 'es'}.` : 'No adjacent mountain hexes; gained 0 rock.',
        `played mining and gained ${gained} rock`
    );
}

async function handleIrrigationProgressCard() {
    savePlayerStateToHistory();
    const hexCount = getPlayerAdjacentHexCountByResource(PLAYER_ID, 'hay');
    const gained = hexCount * 2;
    for (let i = 0; i < gained; i++) {
        allPlayersData[PLAYER_ID].hand.push('hay');
    }
    removeOwnProgressCard('irrigation');
    if (gained > 0) {
        socket.emit('catan2_card_pick_log', {
            pid: PLAYER_ID,
            log: 'resource-pick',
            resources: { hay: gained },
            count: gained
        });
    }
    await finishProgressCardPlay(
        'irrigation',
        gained > 0 ? `Gained ${gained} hay from ${hexCount} adjacent field hex${hexCount === 1 ? '' : 'es'}.` : 'No adjacent field hexes; gained 0 hay.',
        `played irrigation and gained ${gained} hay`
    );
}

async function handleMedicineProgressCard() {
    savePlayerStateToHistory();
    const player = allPlayersData[PLAYER_ID];
    if (!player.citiesAndKnights) player.citiesAndKnights = normalizeCitiesAndKnightsState();
    player.citiesAndKnights.medicineActive = true;
    allPlayersData._medicineActivePlayerId = PLAYER_ID;
    removeOwnProgressCard('medicine');
    selectProgressCardBoardTool('city', 'Medicine active: Click one of your settlements to upgrade to a city for 2 rock and 1 hay.');
    await finishProgressCardPlay('medicine', 'Your next city upgrade costs 2 rock and 1 hay.');
}

async function handleEngineerProgressCard() {
    savePlayerStateToHistory();
    const player = allPlayersData[PLAYER_ID];
    if (!player.citiesAndKnights) player.citiesAndKnights = normalizeCitiesAndKnightsState();
    player.citiesAndKnights.engineerActive = true;
    allPlayersData._freeWalls = 1;
    allPlayersData._freeWallsPlayerId = PLAYER_ID;
    removeOwnProgressCard('engineer');
    selectProgressCardBoardTool('wall', 'Engineer active: Click one of your cities without a wall to build a city wall for free.');
    await finishProgressCardPlay('engineer', 'Your next city wall is free.');
}
async function handleSpyProgressCard({ choice }) {
    const targetPlayerId = choice;
    const opponent = allPlayersData[targetPlayerId];
    const opponentName = opponent?.playerName || targetPlayerId;
    const opponentCards = opponent?.citiesAndKnights?.progressCards || [];
    const stealable = opponentCards
        .map((card, index) => ({ card, index }))
        .filter(({ card }) => !PROGRESS_CARD_PASSIVE_CARDS.has(card));

    if (stealable.length === 0) {
        showMessage(`${opponentName} has no Progress Cards you can take.`, 'error');
        return;
    }

    // 🔒 RULE: Once opponent is chosen, Spy is COMMITTED immediately!
    // Deduct Spy card from hand right now so the player cannot back out.
    savePlayerStateToHistory();
    removeOwnProgressCard('spy');
    announceProgressCardPlay(PLAYER_ID, 'spy', `inspecting ${opponentName}'s hand`, `played spy on ${opponentName}`, opponentName);
    updatePlayerUI();
    await saveAllPlayerStatesToBackend(true);

    const modal = document.getElementById('progressCardActionModal');
    const title = document.getElementById('progressCardActionTitle');
    const message = document.getElementById('progressCardActionMessage');
    const choicesContainer = document.getElementById('progressCardActionChoices');
    const notesDisplay = document.getElementById('progressCardActionNotes');
    const confirmButton = document.getElementById('confirmProgressCardAction');
    const dropButton = document.getElementById('dropProgressCardAction');
    const cancelButton = document.getElementById('cancelProgressCardAction');
    const cardImage = document.getElementById('progressCardActionImage');
    const modalBody = document.getElementById('progressCardModalBody');

    title.textContent = `${opponentName}'s Progress Cards`;
    message.textContent = 'Select one card to take into your hand:';
    message.hidden = false;

    // Show Spy card artwork initially
    if (cardImage) {
        cardImage.src = resolveProgressCardImageUrl('spy');
        cardImage.alt = 'Spy';
        cardImage.hidden = false;
        modalBody?.classList.remove('no-card-image');
    }

    if (notesDisplay) {
        notesDisplay.textContent = 'Tap a card to inspect its description.';
        notesDisplay.hidden = false;
    }
    choicesContainer.replaceChildren();

    // 🔒 LOCKDOWN: Completely hide Cancel & Drop. The player MUST select a card and take it!
    if (dropButton) dropButton.hidden = true;
    if (cancelButton) cancelButton.hidden = true;
    if (confirmButton) {
        confirmButton.textContent = 'Take Card';
        confirmButton.disabled = true; // Disabled until a card is tapped
        confirmButton.hidden = false;
    }

    let chosenCardIndex = null;
    let chosenCardName = null;

    const selectedChoiceIndex = await new Promise(resolve => {
        const buttons = stealable.map(({ card, index }) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'c2-progress-action-choice';

            const image = document.createElement('img');
            image.src = resolveProgressCardImageUrl(card);
            image.alt = formatCardName(card);
            button.appendChild(image);

            const label = document.createElement('span');
            label.textContent = formatCardName(card);
            button.appendChild(label);

            button.addEventListener('click', () => {
                chosenCardIndex = index;
                chosenCardName = card;
                buttons.forEach(b => b.element.classList.toggle('selected', b.value === index));

                // Preview the clicked card's artwork on the left
                if (cardImage) {
                    cardImage.src = resolveProgressCardImageUrl(card);
                    cardImage.alt = formatCardName(card);
                }

                // Show detailed rule description on the right
                if (notesDisplay) {
                    notesDisplay.textContent = window.CATAN2_PROGRESS_CARD_NOTES?.[card] || 'No description available.';
                }

                // Unlock the "Take Card" button
                if (confirmButton) confirmButton.disabled = false;
            });

            choicesContainer.appendChild(button);
            return { element: button, value: index, card: card };
        });

        // Block clicking outside the modal from closing it
        const blockBackdropClick = (e) => {
            if (e.target === modal) {
                e.stopPropagation();
            }
        };
        modal.addEventListener('click', blockBackdropClick, true);

        const onConfirmClick = () => {
            if (chosenCardIndex !== null) {
                modal.classList.add('hidden');
                modal.removeEventListener('click', blockBackdropClick, true);
                confirmButton.removeEventListener('click', onConfirmClick);
                resolve(chosenCardIndex);
            }
        };

        confirmButton.addEventListener('click', onConfirmClick);
        modal.classList.remove('hidden');
    });

    // Restore standard button visibility for future modals
    if (dropButton) dropButton.hidden = false;
    if (cancelButton) cancelButton.hidden = false;

    // Transfer the stolen card from opponent to active player
    const [stolenCard] = opponentCards.splice(selectedChoiceIndex, 1);
    allPlayersData[PLAYER_ID].citiesAndKnights.progressCards.push(stolenCard);

    // Save with allowOtherHandChange so opponent's card reduction is saved on server
    allPlayersData._allowOtherHandChange = true;
    await saveAllPlayerStatesToBackend(true);
    updatePlayerUI();

    showMessage(`You took ${formatCardName(stolenCard)} from ${opponentName}.`);
    socket.emit('catan2_game_action_log', {
        pid: PLAYER_ID,
        message: `took a Progress Card from ${opponentName} with Spy`,
        action: 'stole',
        target_name: opponentName
    });
}

function hasEmptyRoadIntersectionForKnight(playerId) {
    return allJunctions.some(junction => {
        if (!isJunctionOnPlayerRoad(playerId, junction)) return false;
        return !Object.keys(allPlayersData).some(pId =>
            pId.startsWith('player') &&
            (allPlayersData[pId]?.structures || []).some(s => s.junction?.id === junction.id)
        );
    });
}

async function handleDeserterProgressCard() {
    savePlayerStateToHistory();
    removeOwnProgressCard('deserter');
    allPlayersData._deserterWaiting = {
        player: PLAYER_ID,
        removedKnight: null
    };
    await finishProgressCardPlay('deserter', 'Waiting for opponent to remove a knight…', 'played deserter');
    await openDeserterWaitingModal();
}

async function openDeserterWaitingModal() {
    const modal = document.getElementById('progressCardActionModal');
    const title = document.getElementById('progressCardActionTitle');
    const message = document.getElementById('progressCardActionMessage');
    const choicesContainer = document.getElementById('progressCardActionChoices');
    const notesDisplay = document.getElementById('progressCardActionNotes');
    const confirmButton = document.getElementById('confirmProgressCardAction');
    const dropButton = document.getElementById('dropProgressCardAction');
    const cancelButton = document.getElementById('cancelProgressCardAction');

    if (dropButton) dropButton.hidden = true;
    if (notesDisplay) notesDisplay.hidden = true;

    return new Promise(resolve => {
        const cleanup = () => {
            deserterModalUpdateHook = null;
            modal.classList.add('hidden');
            confirmButton.removeEventListener('click', onConfirm);
            cancelButton?.removeEventListener('click', onCancel);
            if (dropButton) dropButton.hidden = false;
            if (cancelButton) {
                cancelButton.hidden = false;
                cancelButton.textContent = 'Cancel';
            }
        };

        const renderModalState = () => {
            const waitingState = allPlayersData._deserterWaiting;
            const removed = waitingState?.removedKnight;

            choicesContainer.replaceChildren();

            // State 1: Still waiting for opponent to remove a knight
            if (!removed) {
                title.textContent = 'Deserter — Waiting for Opponent';
                message.textContent = 'Notify your opponent verbally to remove one of their knights. This window will update automatically when they remove it.';
                message.hidden = false;
                confirmButton.textContent = 'Waiting…';
                confirmButton.disabled = true;
                confirmButton.hidden = false;
                if (cancelButton) {
                    cancelButton.textContent = 'Close';
                    cancelButton.hidden = false;
                    cancelButton.disabled = false;
                }
                return;
            }

            // State 2: Opponent removed a knight! Check ONLY the 2-per-level limit and empty road intersection (Mighty allowed without Politics 3!)
            const level = Math.max(1, Math.min(3, Number(removed.level) || 1));
            const levelName = KNIGHT_LEVEL_NAMES[level];
            const activeLabel = removed.active ? 'Active' : 'Inactive';
            const player = allPlayersData[PLAYER_ID];
            const counts = updatePlayerKnightLevelCounts(player);

            const blockReason = counts[levelName] >= 2
                ? `Cannot place: You already have both ${formatCardName(levelName)} (Level ${level}) knights on the board.`
                : !hasEmptyRoadIntersectionForKnight(PLAYER_ID)
                ? 'Cannot place: You have no empty intersection connected to your road.'
                : '';

            title.textContent = `Deserter — ${removed.ownerName || 'Opponent'} Removed a Knight`;
            message.textContent = blockReason || `Click "Place Knight" to place your free ${activeLabel} Level ${level} (${formatCardName(levelName)}) knight on the board.`;
            message.hidden = false;

            const cardBtn = document.createElement('button');
            cardBtn.type = 'button';
            cardBtn.className = `c2-progress-action-choice ${blockReason ? '' : 'selected'}`.trim();
            cardBtn.disabled = Boolean(blockReason);
            if (blockReason) {
                cardBtn.style.opacity = '0.45';
                cardBtn.style.filter = 'grayscale(1)';
                cardBtn.style.cursor = 'not-allowed';
                cardBtn.title = blockReason;
            }
            const labelSpan = document.createElement('span');
            labelSpan.textContent = `Level ${level} (${formatCardName(levelName)}) — ${activeLabel}`;
            cardBtn.appendChild(labelSpan);
            choicesContainer.appendChild(cardBtn);

            if (blockReason) {
                confirmButton.hidden = true;
                if (cancelButton) {
                    cancelButton.textContent = 'Close';
                    cancelButton.hidden = false;
                    cancelButton.disabled = false;
                }
            } else {
                confirmButton.textContent = 'Place Knight';
                confirmButton.disabled = false;
                confirmButton.hidden = false;
                if (cancelButton) cancelButton.hidden = true;
            }
        };

        const onConfirm = () => {
            const removed = allPlayersData._deserterWaiting?.removedKnight;
            if (!removed) return;
            const level = Math.max(1, minLevel(removed.level));
            function minLevel(v) { return Math.min(3, Number(v) || 1); }
            pendingDeserterLevel = level;
            pendingDeserterActive = Boolean(removed.active);
            const levelName = KNIGHT_LEVEL_NAMES[pendingDeserterLevel];
            const activeText = pendingDeserterActive ? 'active' : 'inactive';
            cleanup();
            selectProgressCardBoardTool(
                'deserter',
                `Click an empty intersection on your road to place your free ${activeText} ${levelName} knight.`
            );
            resolve(true);
        };

        const onCancel = async () => {
            allPlayersData._deserterWaiting = null;
            cleanup();
            await saveAllPlayerStatesToBackend(true);
            resolve(false);
        };

        deserterModalUpdateHook = renderModalState;
        confirmButton.addEventListener('click', onConfirm);
        cancelButton?.addEventListener('click', onCancel);

        renderModalState();
        modal.classList.remove('hidden');
    });
}


async function handleAlchemistProgressCard({ choice }) {
    try {
        const response = await fetch('/catan2/progress_card/alchemist', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ player_id: PLAYER_ID, red: choice.red, yellow: choice.yellow })
        });
        const result = await response.json();
        if (!response.ok || result.status !== 'success') throw new Error(result.message || 'Could not play Alchemist');
        removeOwnProgressCard('alchemist');
        updatePlayerUI();
        showMessage(`Alchemist played. Your next roll will be red ${choice.red} and yellow ${choice.yellow}.`);
    } catch (error) {
        showMessage(error.message, 'error');
    }
}

async function performInventorAction(action, tiles = []) {
    if (inventorRequestPending || progressCardUndoPending) return false;
    inventorRequestPending = true;
    updateUndoButton();
    try {
        const response = await fetch('/catan2/progress_card/inventor', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                player_id: PLAYER_ID,
                action,
                tiles: tiles.map(tile => ({ q: tile.q, r: tile.r }))
            })
        });
        const result = await response.json();
        if (!response.ok || result.status !== 'success') throw new Error(result.message || 'Could not play Inventor');
        await refreshCatanState();
        return true;
    } catch (error) {
        await refreshCatanState();
        showMessage(error.message, 'error');
        return false;
    } finally {
        inventorRequestPending = false;
        updateUndoButton();
    }
}

async function handleInventorProgressCard() {
    if (await performInventorAction('play')) {
        showMessage('Select two number tokens. 2, 6, 8 and 12 cannot be chosen. Use Undo to reverse each step.');
    }
}

async function swapNumbersWithInventor(firstTile, secondTile) {
    if (await performInventorAction('swap', [firstTile, secondTile])) {
        showMessage(`Inventor played. Swapped ${firstTile.number} and ${secondTile.number}.`);
    }
}

let offsetX = 0;
let offsetY = 0;
let boardScale = 1;

let boardCenterRawX = 0;
let boardCenterRawY = 0;

let selectedTool = null;
let selectedSwapItem1 = null;
let selectedSwapItem2 = null;
let builderHistoryStack = [];

let selectedPlayerTool = null;
let selectedRoadStartJunction = null;
let selectedKnightActionTarget = null;
let selectedKnightToMove = null;
let knightMenuToolbarState = null;
let selectedBoardPieceAction = null;
let selectedRoadToMove = null;

let allJunctions = [];
let allEdges = [];

const confirmationModal = document.getElementById('confirmationModal');
const modalMessage = document.getElementById('modalMessage');
const modalConfirmBtn = document.getElementById('modalConfirmBtn');
const modalCancelBtn = document.getElementById('modalCancelBtn');
const robberSelfDiscardModal = document.getElementById('robberSelfDiscardModal');
let lastRobberSelfPromptKey = null;
let robberSelfDiscardModalOpen = false;
let robberMoveRefreshPending = false;

document.getElementById('robberSelfDiscardOk')?.addEventListener('click', () => {
    robberSelfDiscardModal?.classList.add('hidden');
    robberSelfDiscardModalOpen = false;
});
let modalResolve;

const mapZoomToggle = document.getElementById('mapZoomToggle');
function setMapZoom(level) {
    mapZoomLevel = level;
    const zoomViewport = document.querySelector('.map-zoom-viewport');
    zoomViewport.classList.toggle('map-zoomed', mapZoomLevel === 2);
    mapZoomToggle.setAttribute('aria-pressed', String(mapZoomLevel === 2));
    const icon = mapZoomToggle.querySelector('i');
    if (icon) {
        icon.className = `fas ${mapZoomLevel === 2 ? 'fa-magnifying-glass-minus' : 'fa-magnifying-glass-plus'}`;
        mapZoomToggle.title = mapZoomLevel === 2 ? 'Zoom out' : 'Zoom in';
        mapZoomToggle.setAttribute('aria-label', mapZoomToggle.title);
    } else {
        mapZoomToggle.textContent = mapZoomLevel === 2 ? '−' : '+';
        mapZoomToggle.title = mapZoomLevel === 2 ? 'Zoom out' : 'Zoom in';
        mapZoomToggle.setAttribute('aria-label', mapZoomToggle.title);
    }
    resizeCanvas();
    zoomViewport.scrollLeft = isPlayerPage
        ? Math.max(0, (zoomViewport.scrollWidth - zoomViewport.clientWidth) / 2)
        : 0;
    zoomViewport.scrollTop = isPlayerPage
        ? Math.max(0, (zoomViewport.scrollHeight - zoomViewport.clientHeight) / 2)
        : 0;
}
if (mapZoomToggle) {
    mapZoomToggle.addEventListener('click', () => setMapZoom(mapZoomLevel === 1 ? 2 : 1));
}

function normalizeCitiesAndKnightsState(source = {}) {
    const improvements = source.improvements || {};
    const knights = source.knights || {};
    const boundedCount = (value, maximum) => {
        const count = Number.parseInt(value, 10);
        return Number.isFinite(count) ? Math.min(maximum, Math.max(0, count)) : 0;
    };

    return {
        improvements: {
            trade: boundedCount(improvements.trade, 5),
            politics: boundedCount(improvements.politics, 5),
            science: boundedCount(improvements.science, 5)
        },
        knights: {
            basic: boundedCount(knights.basic, 2),
            strong: boundedCount(knights.strong, 2),
            mighty: boundedCount(knights.mighty, 2)
        },
        progressCards: Array.isArray(source.progressCards)
            ? source.progressCards.filter(card => typeof card === 'string').slice(0, 4)
            : [],
        pendingProgressReplacement: source.pendingProgressReplacement === true,
        pendingDiscardedProgressCard: typeof source.pendingDiscardedProgressCard === 'string'
            ? source.pendingDiscardedProgressCard : null,
        cityWalls: boundedCount(source.cityWalls, 3),
        medicineActive: source.medicineActive === true,
        engineerActive: source.engineerActive === true,
        metropolis: ['trade', 'politics', 'science'].includes(source.metropolis) ? source.metropolis : '',
        craneActive: source.craneActive === true,
        smithPromotionsRemaining: boundedCount(source.smithPromotionsRemaining, 2)
    };
}

function updatePlayerKnightLevelCounts(player) {
    player.citiesAndKnights = normalizeCitiesAndKnightsState(player.citiesAndKnights);
    const counts = { basic: 0, strong: 0, mighty: 0 };
    const levelNames = { 1: 'basic', 2: 'strong', 3: 'mighty' };

    (player.structures || []).forEach(structure => {
        if (structure.type !== 'knight') return;
        const level = Math.max(1, Math.min(3, Number(structure.knightLevel) || 1));
        structure.knightLevel = level;
        counts[levelNames[level]]++;
    });

    player.citiesAndKnights.knights = counts;
    return counts;
}

// Mighty knights need the politics book at level 3+ (the Fortress in the official rules).
function getKnightLevelUpBlockReason(player, level, levelCounts) {
    if (level >= 3) return 'Maximum knight level reached';
    const nextLevelName = { 1: 'strong', 2: 'mighty' }[level];
    if (levelCounts[nextLevelName] >= 2) return 'No knight pieces are available at the next level';
    if (level + 1 === 3 && (Number(player.citiesAndKnights?.improvements?.politics) || 0) < 3) {
        return 'Mighty knights require Politics level 3 or higher';
    }
    return null;
}

function updatePlayerCityWallCount(player) {
    player.citiesAndKnights = normalizeCitiesAndKnightsState(player.citiesAndKnights);
    const wallCount = (player.structures || []).filter(structure =>
        structure.type === 'city' && structure.hasWall === true
    ).length;
    player.citiesAndKnights.cityWalls = Math.min(3, wallCount);
    return player.citiesAndKnights.cityWalls;
}

function setKnightMenuToolbarLock(locked) {
    const toolbarButtons = [...document.querySelectorAll('#player-tool-select .btn-tool')];
    if (locked) {
        if (knightMenuToolbarState) return;
        knightMenuToolbarState = toolbarButtons.map(button => ({ button, disabled: button.disabled }));
        toolbarButtons.forEach(button => {
            button.disabled = true;
        });
        return;
    }

    if (!knightMenuToolbarState) return;
    knightMenuToolbarState.forEach(({ button, disabled }) => {
        button.disabled = disabled;
    });
    knightMenuToolbarState = null;
    updateSetupControls();
}

function openBoardPieceActionMenu(pieceType, piece, ownerId = PLAYER_ID) {
    setKnightMenuToolbarLock(true);
    selectedBoardPieceAction = { pieceType, piece, ownerId };
    const title = document.getElementById('boardPieceActionTitle');
    const message = document.getElementById('boardPieceActionMessage');
    const choices = document.getElementById('boardPieceActionChoices');
    const isOpponentRoad = pieceType === 'opponent-road';
    const isRobber = pieceType === 'robber';
    title.hidden = isRobber;
    message.hidden = false;
    message.classList.toggle('c2-compact-action-text', isRobber);
    document.getElementById('boardPieceActionModal').classList.toggle('c2-compact-action-modal', isRobber);
    if (isRobber) {
        message.textContent = 'Move robber';
        document.getElementById('boardPieceActionModal').setAttribute('aria-label', 'Move Robber');
        choices.replaceChildren();
        appendBoardPieceActionButtons(choices, [{ value: 'move', label: 'Move Robber', icon: 'fa-arrows-alt' }]);
        document.getElementById('boardPieceActionModal').classList.remove('hidden');
        return;
    }
    title.textContent = isOpponentRoad ? `${allPlayersData[ownerId]?.playerName || ownerId}'s Road` : pieceType === 'road' ? 'Road' : 'City';
    message.textContent = isOpponentRoad
        ? 'Diplomat: remove this road and return it to its owner.'
        : pieceType === 'road'
        ? 'Diplomat: move this road to a free edge connected to your road network.'
        : piece.hasWall ? 'Choose a city action.' : 'Convert this city to a house?';

    choices.replaceChildren();

    const actions = isOpponentRoad
        ? [{ value: 'remove', label: 'Remove road', icon: 'fa-trash' }]
        : pieceType === 'road'
        ? [{ value: 'move', label: 'Move road', icon: 'fa-arrows-alt' }] // 💡 ONLY SHOWS MOVE ROAD (No delete/remove button for player's own road!)
        : [{ value: 'house', label: 'Convert city to house', icon: 'fa-home' }];

    if (pieceType === 'city' && piece.hasWall) {
        actions.push({ value: 'remove-wall', label: 'Remove wall', icon: 'fa-minus' });
    }
    appendBoardPieceActionButtons(choices, actions, pieceType === 'road' || pieceType === 'opponent-road');
    document.getElementById('boardPieceActionModal').classList.remove('hidden');
}

function appendBoardPieceActionButtons(choices, actions, omitCancelButton = false) {
    actions.forEach(action => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'c2-board-piece-action-option';
        button.dataset.boardPieceAction = action.value;
        button.title = action.label;
        button.setAttribute('aria-label', action.label);
        const icon = document.createElement('i');
        icon.className = `fas ${action.icon}`;
        icon.setAttribute('aria-hidden', 'true');
        button.appendChild(icon);
        choices.appendChild(button);
    });

    if (omitCancelButton) return;

    const cancelButton = document.createElement('button');
    cancelButton.type = 'button';
    cancelButton.id = 'cancelBoardPieceAction';
    cancelButton.className = 'c2-board-piece-action-option c2-board-piece-action-cancel';
    cancelButton.title = 'Cancel';
    cancelButton.setAttribute('aria-label', 'Cancel');
    const cancelIcon = document.createElement('i');
    cancelIcon.className = 'fas fa-times';
    cancelIcon.setAttribute('aria-hidden', 'true');
    cancelButton.appendChild(cancelIcon);
    choices.appendChild(cancelButton);
}


function closeBoardPieceActionMenu() {
    document.getElementById('boardPieceActionModal').classList.add('hidden');
    selectedBoardPieceAction = null;
    diplomatActive = false;
    setKnightMenuToolbarLock(false);
}

async function applyBoardPieceAction(action) {
    if (!selectedBoardPieceAction) return;
    const { pieceType, piece, ownerId } = selectedBoardPieceAction;
    const player = allPlayersData[PLAYER_ID];
    const ownerName = allPlayersData[ownerId]?.playerName || ownerId;

    if (pieceType === 'robber' && action === 'move') {
        closeBoardPieceActionMenu();
        if (canPlayerMoveRobber()) selectRobberTool();
        return;
    }

    if (pieceType === 'road' && action === 'move') {
        selectedRoadToMove = piece;
        selectedBoardPieceAction = null;
        document.getElementById('boardPieceActionModal').classList.add('hidden');
        showMessage('Click an unoccupied edge to move this road. Press Escape to cancel.');
        return;
    }

    if (pieceType === 'opponent-road' && action === 'remove') {
        const ownerRoads = allPlayersData[ownerId]?.roads || [];
        const roadIndex = ownerRoads.indexOf(piece);
        if (!diplomatActive || roadIndex < 0) return closeBoardPieceActionMenu();
        savePlayerStateToHistory();
        ownerRoads.splice(roadIndex, 1);
        // Only deduct the card when the action is actually confirmed!
        removeOwnProgressCard('diplomat');
        diplomatActive = false;
        updateLongestRoadHolder();
    } else if (pieceType === 'road' && action === 'remove') {
        const roadIndex = (player.roads || []).indexOf(piece);
        if (roadIndex < 0) return closeBoardPieceActionMenu();
        savePlayerStateToHistory();
        player.roads.splice(roadIndex, 1);
        // If removed via Diplomat, deduct the card now
        if (diplomatActive) {
            removeOwnProgressCard('diplomat');
            diplomatActive = false;
        }
        updateLongestRoadHolder();

    } else if (pieceType === 'city' && action === 'house') {
        if (!(player.structures || []).includes(piece)) return closeBoardPieceActionMenu();
        savePlayerStateToHistory();
        if (piece.hasWall) {
            piece.hasWall = false;
            updatePlayerCityWallCount(player);
        }
        piece.type = 'house';
    } else if (pieceType === 'city' && action === 'remove-wall' && piece.hasWall) {
        if (!(player.structures || []).includes(piece)) return closeBoardPieceActionMenu();
        savePlayerStateToHistory();
        piece.hasWall = false;
        updatePlayerCityWallCount(player);
    } else {
        return;
    }

    const actionMessage = pieceType === 'opponent-road'
        ? `removed ${ownerName}'s road with Diplomat`
        : pieceType === 'road'
        ? 'removed a road from the board'
        : action === 'remove-wall' ? 'removed a city wall' : 'converted a city to a house';
    closeBoardPieceActionMenu();
    showMessage(`You ${actionMessage}.`);
    socket.emit('catan2_game_action_log', { pid: PLAYER_ID, message: actionMessage });
    drawBoard();
    updatePlayerUI();
    await saveAllPlayerStatesToBackend();
}

function canKnightTakeAction(knight) {
    return knight?.active === true && knight.activatedThisTurn !== true;
}
function getSmithPromotionsRemaining(player = allPlayersData[PLAYER_ID]) {
    const fromPlayer = Number(player?.citiesAndKnights?.smithPromotionsRemaining) || 0;
    const fromGlobal = allPlayersData._smithActivePlayerId === PLAYER_ID
        ? (Number(allPlayersData._smithPromotionsRemaining) || 0)
        : 0;
    return Math.max(fromPlayer, fromGlobal);
}

function openKnightActionMenu(knight) {
    setKnightMenuToolbarLock(true);
    selectedKnightActionTarget = knight;
    const level = Math.max(1, Math.min(3, Number(knight.knightLevel) || 1));
    const levelNames = { 1: 'Basic', 2: 'Strong', 3: 'Mighty' };
    const player = allPlayersData[PLAYER_ID];
    const levelCounts = updatePlayerKnightLevelCounts(player);
    const freeUpButton = document.querySelector('[data-knight-action="free-up"]');
    const payUpButton = document.querySelector('[data-knight-action="pay-up"]');
    const moveButton = document.querySelector('[data-knight-action="move"]');
    const attackButton = document.querySelector('[data-knight-action="attack"]');
    const activateButton = document.querySelector('[data-knight-action="activate"]');

    // Always hide the old free-up button
    if (freeUpButton) {
        freeUpButton.hidden = true;
        freeUpButton.style.display = 'none';
    }

    const smithRemaining = getSmithPromotionsRemaining(player);
    const smithAlreadyUsedOnThisKnight = smithRemaining > 0 && knight.smithPromoted === true;

    document.getElementById('knightActionTitle').textContent = `${levelNames[level]} Knight (${knight.active ? 'active' : 'inactive'})`;
    const levelUpBlockReason = getKnightLevelUpBlockReason(player, level, levelCounts)
        || (smithAlreadyUsedOnThisKnight ? 'Smith can only promote each knight by 1 level (choose another knight)' : null);

    payUpButton.disabled = Boolean(levelUpBlockReason);
    payUpButton.title = levelUpBlockReason
        || (smithRemaining > 0
            ? `Free Smith promotion to ${levelNames[level + 1]} (${smithRemaining} left)`
            : `Pay 1 rock and 1 sheep to level up to ${levelNames[level + 1]}`);
    payUpButton.setAttribute('aria-label', payUpButton.title);

    const activationWait = knight.active && knight.activatedThisTurn === true;
    moveButton.disabled = !canKnightTakeAction(knight);
    moveButton.title = activationWait ? 'Wait until your next turn after activating this knight'
        : knight.active ? 'Choose a destination on one of your roads' : 'Activate this knight before moving it';
    moveButton.setAttribute('aria-label', moveButton.title);
        const isTurn = typeof isMyActiveTurn === 'function' ? isMyActiveTurn() : (allPlayersData._gameStarted !== false && allPlayersData._currentTurnPlayerId === PLAYER_ID && allPlayersData._turnPhase !== 'setup');
    const robberNearby = isRobberAdjacentToJunction(knight.junction);
    attackButton.disabled = !canKnightTakeAction(knight) || !robberNearby;
    attackButton.title = activationWait ? 'Wait until your next turn after activating this knight' : !knight.active
        ? 'Activate this knight before attacking'
        : robberNearby ? 'Move the robber from an adjacent hex' : 'No robber in an adjacent hex';
    attackButton.setAttribute('aria-label', attackButton.title);

    // Disable activation if already active OR if it is not your turn
    activateButton.disabled = Boolean(knight.active) || !isTurn;
    activateButton.title = knight.active ? 'This knight is already active'
        : !isTurn ? 'Knights can only be activated on your own turn'
        : 'Activate this knight for 1 grain';
    activateButton.setAttribute('aria-label', activateButton.title);
    document.getElementById('knightActionModal').classList.remove('hidden');

}

async function applyKnightAction(action) {
    const player = allPlayersData[PLAYER_ID];
    const structures = player.structures || [];
    const knightIndex = structures.indexOf(selectedKnightActionTarget);
    if (knightIndex < 0) return;

    const knight = structures[knightIndex];
    const level = Math.max(1, Math.min(3, Number(knight.knightLevel) || 1));
    const modal = document.getElementById('knightActionModal');
    let actionMessage;

    if (action === 'pay-up') {
        const smithRemaining = getSmithPromotionsRemaining(player);
        if (smithRemaining > 0 && knight.smithPromoted === true) {
            showMessage('Smith can only promote each knight once. Select a different knight.', 'error');
            return;
        }
        const blockReason = getKnightLevelUpBlockReason(player, level, updatePlayerKnightLevelCounts(player));
        if (blockReason) {
            showMessage(`${blockReason}.`, 'error');
            return;
        }
        if (smithRemaining > 0) {
            savePlayerStateToHistory();
            knight.knightLevel = level + 1;
            const nextRemaining = smithRemaining - 1;
            player.citiesAndKnights.smithPromotionsRemaining = nextRemaining;
            allPlayersData._smithPromotionsRemaining = nextRemaining;
            if (nextRemaining > 0) {
                knight.smithPromoted = true;
            } else {
                allPlayersData._smithActivePlayerId = null;
                structures.forEach(s => { if (s.type === 'knight') delete s.smithPromoted; });
            }
            actionMessage = `promoted a knight to ${['', 'basic', 'strong', 'mighty'][knight.knightLevel]} for free with Smith`;
        } else {
            if (!checkAndDeductCards(PLAYER_ID, 'knight', true)) return;
            knight.knightLevel = level + 1;
            actionMessage = `paid rock and sheep to level up a knight to ${['', 'basic', 'strong', 'mighty'][knight.knightLevel]}`;
        }
    } 
    else if (action === 'activate') {
        if (typeof isMyActiveTurn === 'function' && !isMyActiveTurn()) {
            showMessage('You can only activate knights on your own turn.', 'error');
            return;
        }
        if (knight.active) return;
        const grainIndex = player.hand.indexOf('hay');

        if (grainIndex < 0) {
            showMessage('You need 1 grain to activate this knight.', 'error');
            return;
        }
        savePlayerStateToHistory();
        player.hand.splice(grainIndex, 1);
        knight.active = true;
        knight.activatedThisTurn = true;
        actionMessage = 'activated a knight';
    } 
    else if (action === 'remove') {
        savePlayerStateToHistory();
        structures.splice(knightIndex, 1);
        actionMessage = 'removed a knight from the board';
    } 
    else{
        return;
    }


    updatePlayerKnightLevelCounts(player);
    selectedKnightActionTarget = null;
    modal.classList.add('hidden');
    setKnightMenuToolbarLock(false);
    showMessage(`You ${actionMessage}.`);
    socket.emit('catan2_game_action_log', {
        pid: PLAYER_ID, message: actionMessage, piece: 'knight',
        action: action === 'free-up' || action === 'pay-up' ? 'upgraded' : action === 'activate' ? 'activated' : 'removed'
    });
    drawBoard();
    updatePlayerUI();
    await saveAllPlayerStatesToBackend();
}
async function upgradeProgressBook(track) {
    if (typeof isMyActiveTurn === 'function' && !isMyActiveTurn()) {
        showMessage('You can only upgrade city improvements on your own turn.', 'error');
        return;
    }
    if (!Object.hasOwn(PROGRESS_BOOK_COMMODITIES, track)) return;

    const player = allPlayersData[PLAYER_ID];
    player.citiesAndKnights = normalizeCitiesAndKnightsState(player.citiesAndKnights);
    const improvements = player.citiesAndKnights.improvements;
    const currentLevel = improvements[track];
    if (currentLevel >= 5) {
        showMessage(`${track[0].toUpperCase()}${track.slice(1)} is already at the maximum level.`, 'error');
        return;
    }

    const nextLevel = currentLevel + 1;
    if (!allPlayersData.metropolisOwners) {
        allPlayersData.metropolisOwners = { trade: null, politics: null, science: null };
    }

    // Count player's cities and currently owned metropolises
    const playerCityCount = (player.structures || []).filter(s => s.type === 'city').length;
    const currentMetroOwner = allPlayersData.metropolisOwners[track] || null;
    const alreadyOwnsThisMetro = currentMetroOwner === PLAYER_ID;
    const ownedMetroCount = getPlayerMetropolisCount(PLAYER_ID);

    // Official Rule: To upgrade to Level 4+ (or claim a new Metropolis), player must have an available City (metropolises <= cities)
    if (nextLevel >= 4 && !alreadyOwnsThisMetro && ownedMetroCount >= playerCityCount) {
        showMessage(
            playerCityCount === 0
                ? `You need at least 1 city on the board to upgrade ${track} to level ${nextLevel} (for a Metropolis).`
                : `All ${playerCityCount} of your cities already have a Metropolis. Build another city before upgrading ${track} to level ${nextLevel}.`,
            'error'
        );
        return;
    }

    const commodity = PROGRESS_BOOK_COMMODITIES[track];
    const hasCraneDiscount = player.citiesAndKnights?.craneActive === true || allPlayersData._craneActivePlayerId === PLAYER_ID;
    const baseCost = currentLevel + 1;
    const cost = hasCraneDiscount ? Math.max(0, baseCost - 1) : baseCost;
    const hand = player.hand || [];
    const available = hand.filter(card => card === commodity).length;

    if (available < cost) {
        const discountNotice = hasCraneDiscount ? ' (with Crane discount)' : '';
        showMessage(`You need ${cost} ${commodity} to upgrade ${track}${discountNotice}.`, 'error');
        return;
    }

    savePlayerStateToHistory();
    for (let cardNumber = 0; cardNumber < cost; cardNumber++) {
        const cardIdx = hand.indexOf(commodity);
        if (cardIdx >= 0) hand.splice(cardIdx, 1);
    }
    improvements[track] = nextLevel;

    // Single-use: consume the Crane discount
    if (hasCraneDiscount) {
        allPlayersData._craneActivePlayerId = null;
        player.citiesAndKnights.craneActive = false;
    }

    // 🏛️ Automatic Metropolis Allocation:
    // - Level 4: claims unowned Metropolis
    // - Level 5: steals Metropolis from a Level 4 holder (changes at most once at Level 5)
    // - Must satisfy: new total metropolises for this player <= player's city count
    const currentOwnerLevel = currentMetroOwner
        ? (Number(allPlayersData[currentMetroOwner]?.citiesAndKnights?.improvements?.[track]) || 0)
        : 0;
    const newOwnedMetroCountIfAwarded = alreadyOwnsThisMetro ? ownedMetroCount : ownedMetroCount + 1;
    const hasCityForMetropolis = newOwnedMetroCountIfAwarded <= playerCityCount;

    let awardedMetropolis = false;
    if (hasCityForMetropolis) {
        if (nextLevel === 4 && !currentMetroOwner) {
            allPlayersData.metropolisOwners[track] = PLAYER_ID;
            awardedMetropolis = true;
        } else if (nextLevel === 5 && currentMetroOwner !== PLAYER_ID && currentOwnerLevel < 5) {
            allPlayersData.metropolisOwners[track] = PLAYER_ID;
            awardedMetropolis = true;
        }
    }

    const trackTitle = `${track[0].toUpperCase()}${track.slice(1)}`;
    if (awardedMetropolis) {
        const awardLog = Array.isArray(allPlayersData.vpAwardLog) ? allPlayersData.vpAwardLog : [];
        awardLog.push({
            type: 'metropolis',
            track: trackTitle,
            playerName: player.playerName,
            previousOwnerName: currentMetroOwner ? allPlayersData[currentMetroOwner]?.playerName : null
        });
        allPlayersData.vpAwardLog = awardLog;
    }

    const metroSuffix = awardedMetropolis ? ` and claimed the ${trackTitle} Metropolis (+2 VP)!` : '.';
    const upgradeMessage = hasCraneDiscount
        ? `${trackTitle} upgraded to level ${nextLevel} with Crane discount (-1 ${commodity})${metroSuffix}`
        : `${trackTitle} upgraded to level ${nextLevel}${metroSuffix}`;

    showMessage(upgradeMessage);
    socket.emit('catan2_game_action_log', {
        pid: PLAYER_ID,
        message: hasCraneDiscount
            ? `upgraded ${track} to level ${nextLevel} using Crane (-1 ${commodity})`
            : `upgraded ${track} to level ${nextLevel}`
    });
    if (awardedMetropolis) {
        socket.emit('catan2_game_action_log', {
            pid: PLAYER_ID,
            message: `claimed the ${trackTitle} Metropolis (+2 VP)`
        });
    }
    updatePlayerUI();
    await saveAllPlayerStatesToBackend(true);
}


let selectedProgressBookTrack = null;

function closeProgressBookActionMenu() {
    document.getElementById('progressBookActionModal').classList.add('hidden');
    selectedProgressBookTrack = null;
}

function isMyActiveTurn() {
    return isPlayerPage &&
           allPlayersData._gameStarted !== false &&
           allPlayersData._currentTurnPlayerId === PLAYER_ID &&
           allPlayersData._turnPhase !== 'setup';
}

function openProgressBookActionMenu(track) {
    if (!isMyActiveTurn()) {
        showMessage('You can only upgrade city improvements on your own turn.', 'error');
        return;
    }
    if (!Object.hasOwn(PROGRESS_BOOK_COMMODITIES, track)) return;
    const level = allPlayersData[PLAYER_ID].citiesAndKnights.improvements[track];
    const upgradeButton = document.getElementById('confirmProgressBookUpgrade');
    selectedProgressBookTrack = track;
    document.getElementById('progressBookActionTitle').textContent = `${track[0].toUpperCase()}${track.slice(1)} Progress`;
    upgradeButton.disabled = level >= 5;
    document.getElementById('progressBookActionModal').classList.remove('hidden');
    (upgradeButton.disabled ? document.getElementById('cancelProgressBookUpgrade') : upgradeButton).focus();
}


Object.keys(allPlayersData).filter(playerId => playerId.startsWith('player')).forEach(playerId => {
    allPlayersData[playerId].citiesAndKnights = normalizeCitiesAndKnightsState(allPlayersData[playerId].citiesAndKnights);
});

let playerMessageTimeout = null;

function dismissPlayerMessage() {
    if (playerMessageTimeout !== null) {
        window.clearTimeout(playerMessageTimeout);
        playerMessageTimeout = null;
    }
    messageBox.replaceChildren();
    messageBox.className = 'message-box';
    messageBox.hidden = true;
}

function showMessage(message, type = 'info') {
    if (!message) return;
    if (isGamePage) {
        const notification = document.createElement('div');
        notification.className = `game-toast ${type === 'error' ? 'game-toast-error' : 'game-toast-info'}`;
        notification.textContent = message;
        messageBox.appendChild(notification);
        void messageBox.offsetHeight;
        messageBox.scrollTop = messageBox.scrollHeight;
        window.setTimeout(() => notification.remove(), 30000);
        window.requestAnimationFrame(() => {
            messageBox.scrollTop = messageBox.scrollHeight;
        });
        return;
    }

    if (isPlayerPage) {
        if (playerMessageTimeout !== null) window.clearTimeout(playerMessageTimeout);
        messageBox.replaceChildren();
        messageBox.className = `message-box catan-player-notification ${type === 'error' ? 'catan-player-notification-error' : 'catan-player-notification-info'}`;
        const messageText = document.createElement('span');
        messageText.textContent = message;
        const dismissButton = document.createElement('button');
        dismissButton.type = 'button';
        dismissButton.className = 'catan-player-notification-close';
        dismissButton.title = 'Dismiss notification';
        dismissButton.setAttribute('aria-label', 'Dismiss notification');
        const closeIcon = document.createElement('i');
        closeIcon.className = 'fas fa-times';
        closeIcon.setAttribute('aria-hidden', 'true');
        dismissButton.appendChild(closeIcon);
        dismissButton.addEventListener('click', dismissPlayerMessage);
        messageBox.append(messageText, dismissButton);
        messageBox.hidden = false;
        playerMessageTimeout = window.setTimeout(dismissPlayerMessage, 5000);
        return;
    }

    messageBox.textContent = message;
    messageBox.className = `message-box ${type === 'error' ? 'bg-red-100 text-red-800 border-red-300' : 'bg-yellow-100 text-yellow-800 border-orange-300'}`;
}

function showConfirmation(message, confirmLabel = 'Confirm', cancelLabel = 'Cancel') {
    modalMessage.textContent = message;
    modalConfirmBtn.textContent = confirmLabel;
    modalCancelBtn.textContent = cancelLabel;
    confirmationModal.classList.remove('hidden');
    return new Promise(resolve => {
        modalResolve = resolve;
    });
}

function hideConfirmation() {
    confirmationModal.classList.add('hidden');
}

if (modalConfirmBtn && modalCancelBtn) {
    modalConfirmBtn.addEventListener('click', () => {
        hideConfirmation();
        if (modalResolve) modalResolve(true);
    });

    modalCancelBtn.addEventListener('click', () => {
        hideConfirmation();
        if (modalResolve) modalResolve(false);
    });
}

function preloadImages() {
    return Promise.all(Object.entries(resourceImagePaths).map(([type, path]) => new Promise(resolve => {
        const image = new Image();
        image.onload = () => { loadedResourceImages[type] = image; resolve(); };
        image.onerror = () => { loadedResourceImages[type] = null; resolve(); };
        image.src = path;
    })));
}

function drawBoard() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.save();
    ctx.scale(boardScale, boardScale);

    const lastDice = allPlayersData.lastDiceRoll?.dice;
    const lastTotal = Array.isArray(lastDice) ? lastDice[0] + lastDice[1] : null;
    boardTiles.forEach(tile => {
        const pixel = hexToPixel(tile.q, tile.r, offsetX, offsetY);
        const image = loadedResourceImages[tile.type];
        drawHex(ctx, pixel.x, pixel.y, TILE_RADIUS, RESOURCE_COLORS[tile.type], image);
        if (diceHighlightVisible && lastTotal !== null && lastTotal !== 7 && tile.number === lastTotal && tile.type !== 'desert') {
            drawDiceHighlight(ctx, pixel.x, pixel.y, TILE_RADIUS);
        }
        if (tile.number !== null) {
            drawNumber(ctx, pixel.x, pixel.y, tile.number);
        }
        if (isPlayerPage && selectedPlayerTool === 'inventor' && inventorFirstTile
            && tile.q === inventorFirstTile.q && tile.r === inventorFirstTile.r) {
            ctx.save();
            ctx.beginPath();
            ctx.arc(pixel.x, pixel.y, NUMBER_RADIUS + 5, 0, Math.PI * 2);
            ctx.strokeStyle = '#ffde00';
            ctx.lineWidth = 5;
            ctx.shadowColor = '#ffde00';
            ctx.shadowBlur = 16;
            ctx.stroke();
            ctx.restore();
        }
    });

    for (const playerId in allPlayersData) {
        if (playerId.startsWith('player')){
            const playerData = allPlayersData[playerId];
            if (playerData) {
                (playerData.roads || []).forEach(road => {
                    const edge = getBoardRoadEdge(road, allEdges);
                    if (edge) drawRoad(ctx, edge, PLAYER_COLORS[road.owner] || PLAYER_COLORS[playerId] || '#555555', offsetX, offsetY);
                });
                (playerData.structures || []).forEach(structure => {
                    const ownerColor = PLAYER_COLORS[structure.owner];
                    if (structure.type === 'house') {
                        drawHouse(ctx, structure.junction, ownerColor, offsetX, offsetY);
                    } else if (structure.type === 'city') {
                        drawCity(ctx, structure.junction, ownerColor, offsetX, offsetY);
                        if (structure.hasWall) {
                            drawCityWall(ctx, structure.junction, ownerColor, offsetX, offsetY);
                        }
                    } else if (structure.type === 'knight') {
                        drawKnight(
                            ctx,
                            structure.junction,
                            ownerColor,
                            offsetX,
                            offsetY,
                            structure.knightLevel,
                            structure.active
                        );
                    }
                });
            }
        }
    }

    if (isRobberOnBoard()) {
        const robberReady = (isPlayerPage && canPlayerMoveRobber()) || (isGamePage && gameRobberMoveSelected);
        const revealNumber = isPlayerPage && selectedPlayerTool === 'inventor';
        if (robberReady && !revealNumber) drawRobberReadyGlow();
        ctx.save();
        // Fade the robber so Inventor players can read the number token under it.
        if (revealNumber) ctx.globalAlpha = 0.2;
        else if (robberReady) {
            ctx.shadowColor = '#ffee00';
            ctx.shadowBlur = 18 + 18 * (Math.sin(Date.now() / 200) + 1) / 2;
        }
        drawRobber(ctx, allPlayersData['robber'], offsetX, offsetY);
        ctx.restore();
    }
    if (allPlayersData.merchant && allPlayersData.merchant.q !== 100 && allPlayersData.merchant.r !== 100) {
        const merchantOwner = allPlayersData.merchant.owner;
        drawMerchant(ctx, allPlayersData.merchant, PLAYER_COLORS[merchantOwner], offsetX, offsetY);
    }

    if (allJunctions.length === 0 && boardTiles.length > 0) {
        allJunctions = getAllJunctions();
    }

        const portTiles = boardTiles.slice().sort((t1, t2) => (t1.q - t2.q) || (t1.r - t2.r));
    const portJunctionMap = new Map();
    portTiles.forEach(tile => {
        const rawPixel = hexToRawPixel(tile.q, tile.r);
        getHexVertices(rawPixel.x, rawPixel.y, TILE_RADIUS).forEach(v => {
            const id = `${Math.round(v.x)},${Math.round(v.y)}`;
            if (!portJunctionMap.has(id)) portJunctionMap.set(id, { x: v.x, y: v.y, id });
        });
    });
    const perimeterJunctions = Array.from(portJunctionMap.values())
        .filter(junction => countTilesForJunction(junction, boardTiles) < 3);

    if (window.SHOW_PORT_INDEX) {
        perimeterJunctions.forEach((junction, index) => {
            const lx = junction.x + offsetX, ly = junction.y + offsetY;
            ctx.save();
            ctx.beginPath();
            ctx.arc(lx, ly, 11, 0, Math.PI * 2);
            ctx.fillStyle = 'white';
            ctx.fill();
            ctx.strokeStyle = '#333';
            ctx.stroke();
            ctx.fillStyle = '#000';
            ctx.font = 'bold 12px Inter';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(index, lx, ly);
            ctx.restore();
        });
    }

    const portCx = boardCenterRawX + offsetX;
    const portCy = boardCenterRawY + offsetY;
    PORT_PAIRS_4P.forEach(p => {
        const ja = perimeterJunctions[p.a];
        const jb = perimeterJunctions[p.b];
        if (!ja || !jb) return;   // bad number, skip
        drawPortPair(
            ctx,
            { x: ja.x + offsetX, y: ja.y + offsetY },
            { x: jb.x + offsetX, y: jb.y + offsetY },
            p.type, p.ratio, portCx, portCy
        );
    });

    if (isGamePage) {
        if (selectedTool === 'swap') {
            if (selectedSwapItem1) {
                const pixel = hexToPixel(selectedSwapItem1.tile.q, selectedSwapItem1.tile.r, offsetX, offsetY);
                ctx.strokeStyle = 'cyan';
                ctx.lineWidth = 4;

                if (selectedSwapItem1.type === 'tile') {
                    ctx.beginPath();
                    const vertices = getHexVertices(pixel.x, pixel.y, TILE_RADIUS);
                    ctx.moveTo(vertices[0].x, vertices[0].y);
                    for (let i = 1; i < 6; i++) {
                        ctx.lineTo(vertices[i].x, vertices[i].y);
                    }
                    ctx.closePath();
                    ctx.stroke();
                } else if (selectedSwapItem1.type === 'number') {
                    ctx.beginPath();
                    ctx.arc(pixel.x, pixel.y, NUMBER_RADIUS + 2, 0, Math.PI * 2);
                    ctx.stroke();
                }
            }
            if (selectedSwapItem2) {
                const pixel = hexToPixel(selectedSwapItem2.tile.q, selectedSwapItem2.tile.r, offsetX, offsetY);
                ctx.strokeStyle = 'magenta';
                ctx.lineWidth = 4;

                if (selectedSwapItem2.type === 'tile') {
                    ctx.beginPath();
                    const vertices = getHexVertices(pixel.x, pixel.y, TILE_RADIUS);
                    ctx.moveTo(vertices[0].x, vertices[0].y);
                    for (let i = 1; i < 6; i++) {
                        ctx.lineTo(vertices[i].x, vertices[i].y);
                    }
                    ctx.closePath();
                    ctx.stroke();
                } else if (selectedSwapItem2.type === 'number') {
                    ctx.beginPath();
                    ctx.arc(pixel.x, pixel.y, NUMBER_RADIUS + 2, 0, Math.PI * 2);
                    ctx.stroke();
                }
            }
        }
    }
    ctx.restore();
}

function saveBuilderState() {
    if (!isGamePage || !boardEditingAllowed) return;

    builderHistoryStack.push({
        tileStates: JSON.parse(JSON.stringify(boardTiles.map(tile => ({ q: tile.q, r: tile.r, type: tile.type, number: tile.number })))),
        robber: allPlayersData['robber'] ? JSON.parse(JSON.stringify(allPlayersData['robber'])) : null,
    });
}

function updateBoardEditingUI() {
    if (!isGamePage) return;
    if (!boardEditingAllowed) {
        selectedTool = null;
        selectedSwapItem1 = null;
        selectedSwapItem2 = null;
    }
    document.querySelectorAll('#boardTools .map-tool:not(#mapZoomToggle)').forEach(button => {
        const editsBoard = ['swap', 'shuffle-cells', 'shuffle-numbers', 'undo'].includes(button.dataset.tool);
        button.disabled = editsBoard && !boardEditingAllowed;
        if (editsBoard && !boardEditingAllowed) button.title = 'Reset the game to edit the board';
        else if (button.dataset.label) button.title = button.dataset.label;
    });
    const swapButton = document.querySelector('#boardTools [data-tool="swap"]');
    if (swapButton) {
        swapButton.classList.toggle('selected', selectedTool === 'swap');
        swapButton.setAttribute('aria-pressed', String(selectedTool === 'swap'));
    }
}
function confirmReset() {
    const dialog = document.getElementById('resetDialog');
    if (!dialog) {
        // Fallback to standard browser confirm if dialog element is missing
        return Promise.resolve(window.confirm('Are you sure you want to reset the game? All player seats and progress will be cleared.'));
    }
    return new Promise(resolve => {
        let confirmed = false;

        // Directly listen to the confirm button click
        const confirmBtn = dialog.querySelector('.game-dialog-confirm') || dialog.querySelector('[value="confirm"]');
        const onConfirm = () => { confirmed = true; };
        confirmBtn?.addEventListener('click', onConfirm, { once: true });

        const onClose = () => {
            dialog.removeEventListener('close', onClose);
            confirmBtn?.removeEventListener('click', onConfirm);
            resolve(confirmed || dialog.returnValue === 'confirm');
        };

        dialog.addEventListener('close', onClose, { once: true });
        dialog.onclick = event => { if (event.target === dialog) dialog.close('cancel'); };
        dialog.showModal();
    });
}
/*
function confirmReset() {
    const dialog = document.getElementById('resetDialog');
    return new Promise(resolve => {
        dialog.returnValue = '';
        dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
        dialog.onclick = event => { if (event.target === dialog) dialog.close(); };
        dialog.showModal();
    });
}
*/

function undoBuilderLastAction() {
    if (!isGamePage) return;
    if (!boardEditingAllowed) {
        showMessage('Reset the game before editing the board.', 'error');
        return;
    }

    if (builderHistoryStack.length > 1) {
        builderHistoryStack.pop();
        const prevState = builderHistoryStack[builderHistoryStack.length - 1];

        prevState.tileStates.forEach(prevTile => {
            const currentTile = boardTiles.find(t => t.q === prevTile.q && t.r === prevTile.r);
            if (currentTile) {
                currentTile.type = prevTile.type;
                currentTile.number = prevTile.number;
            }
        });
        allPlayersData['robber'] = prevState.robber ? JSON.parse(JSON.stringify(prevState.robber)) : null;

        selectedSwapItem1 = null;
        selectedSwapItem2 = null;

        showMessage('Last action undone.');
        drawBoard();
        saveBoardTilesToBackend();
    } else {
        showMessage('No more actions to undo.', 'error');
    }
}

function savePlayerStateToHistory() {
    if (!isPlayerPage || !allPlayersData[PLAYER_ID]) return;

    const undoStack = Array.isArray(allPlayersData._undoStack) ? allPlayersData._undoStack : [];
    const state = JSON.parse(JSON.stringify(allPlayersData));
    delete state._undoStack;
    undoStack.push({ state });
    if (undoStack.length > 3) undoStack.shift();
    allPlayersData._undoStack = undoStack;
    updateUndoButton();
}
function canPlayerUndoLastAction() {
    if (!isPlayerPage || setupPlacementPending || inventorRequestPending || progressCardUndoPending) return false;
    if (allPlayersData._turnPhase === 'setup' || allPlayersData._setupUndoOpen) {
        return getSetupUndoAction()?.player === PLAYER_ID;
    }
    const dbUndoCount = Number(allPlayersData._playerUndoCount) || 0;
    if (dbUndoCount > 0) return true;
    const stack = Array.isArray(allPlayersData._undoStack) ? allPlayersData._undoStack : [];
    const latest = stack.at(-1);
    const owner = latest?.player || latest?.state?._currentTurnPlayerId;
    return allPlayersData._currentTurnPlayerId === PLAYER_ID && owner === PLAYER_ID;
}

function updateUndoButton() {
    const button = document.getElementById('undoButton');
    if (!button) return;
    if (allPlayersData._turnPhase === 'setup' || allPlayersData._setupUndoOpen) {
        const step = getSetupUndoAction();
        const canUndo = canPlayerUndoLastAction();
        button.disabled = !canUndo;
        button.title = canUndo ? `Undo your setup ${step.piece}`
            : step ? 'Wait for the latest setup action to be undone by its owner' : 'No setup actions to undo';
        button.setAttribute('aria-disabled', String(!canUndo));
        return;
    }
    const dbUndoCount = Number(allPlayersData._playerUndoCount) || 0;
    const stackCount = Array.isArray(allPlayersData._undoStack) ? allPlayersData._undoStack.length : 0;
    const undoCount = Math.max(dbUndoCount, stackCount);
    const canUndo = canPlayerUndoLastAction();
    button.disabled = !canUndo;
    button.title = canUndo ? `Undo your last action (${undoCount} available this turn)` : 'Undo unavailable';
    button.setAttribute('aria-disabled', String(!canUndo));
}


let turnRequestPending = false;
let endTurnTimerInterval = null;
let endTurnRemainingSeconds = 0;

function updateGameStartUI() {
    const gameStarted = allPlayersData._gameStarted !== false;
    if (isPlayerPage) {
        document.body.classList.toggle('c2-awaiting-start', !gameStarted);
        const banner = document.getElementById('awaitingStartBanner');
        if (banner) banner.hidden = gameStarted;
    }
    const startButton = document.getElementById('startGameButton');
    if (startButton) {
        startButton.hidden = gameStarted || !document.body.classList.contains('has-player-color');
    }
    if (isPlayerPage && gameStarted && !document.body.classList.contains('has-player-color')) {
        const assignedColor = PLAYER_COLORS[PLAYER_ID];
        if (assignedColor) {
            document.body.classList.add('has-player-color');
            document.body.style.setProperty('--player-color', assignedColor);
            document.body.style.setProperty('--player-color-text', ['#F1C40F', '#FFFFFF'].includes(assignedColor.toUpperCase()) ? '#1a1a1a' : '#ffffff');
            document.querySelector('.player-color-picker')?.remove();
        }
    }
}

document.getElementById('startGameButton')?.addEventListener('click', async () => {
    const startButton = document.getElementById('startGameButton');
    if (startButton.disabled) return;
    startButton.disabled = true;
    try {
        const response = await fetch('/catan2/start_game', { method: 'POST' });
        const result = await response.json();
        if (!response.ok || result.status !== 'success') throw new Error(result.message || 'Could not start the game');
        showMessage(`Game started. Order: ${result.order.join(' > ')}`);
    } catch (error) {
        showMessage(error.message, 'error');
    } finally {
        startButton.disabled = false;
        updateGameStartUI();
    }
});

function updateRollButton() {
    updateGameStartUI();
    const button = document.getElementById('turnButton');
    if (!button) return;

    const currentPlayerId = allPlayersData._currentTurnPlayerId;
    const gameStarted = allPlayersData._gameStarted !== false;
    const isMyTurn = gameStarted && isPlayerPage && currentPlayerId === PLAYER_ID;
    const isSetup = allPlayersData._turnPhase === 'setup';
    const currentPlayerName = allPlayersData[currentPlayerId]?.playerName || 'the next player';
    const currentPlayerLabel = document.getElementById('currentTurnPlayerName');
    if (currentPlayerLabel) {
        currentPlayerLabel.textContent = currentPlayerId ? `=> ${shortPlayerName(currentPlayerName)}` : '';
        currentPlayerLabel.title = currentPlayerId ? currentPlayerName : '';
        currentPlayerLabel.hidden = !currentPlayerId;
    }
    const colorsReady = allPlayersData._colorsReady !== false;
        const isCoolingDown = isMyTurn && !isSetup && allPlayersData._turnRolled === true && endTurnRemainingSeconds > 0;

    const state = !isMyTurn ? 'waiting'
        : turnRequestPending ? 'busy'
        : isSetup ? 'setup'
        : isCoolingDown ? 'cooldown'
        : allPlayersData._turnRolled === true ? 'end'
        : colorsReady ? 'roll' : 'waiting';

        button.dataset.state = state;
    const iconEl = button.querySelector('i');
    
    if (state === 'cooldown') {
        // 💡 Render the countdown number directly inside the button circle!
        button.textContent = endTurnRemainingSeconds;
    } else {
        // Restore standard FontAwesome icons for other turn states
        button.innerHTML = '<i class="fas"></i>';
        const newIcon = button.querySelector('i');
        if (newIcon) {
            newIcon.className = `fas ${state === 'setup' ? 'fa-hammer' : state === 'end' ? 'fa-check' : state === 'busy' ? 'fa-spinner fa-spin' : 'fa-dice'}`;
        }
    }


    button.title = {
        waiting: !gameStarted ? 'Waiting for the game to start'
            : isMyTurn ? 'Waiting for every player to choose a color' : `Not your turn. Waiting for ${currentPlayerName} to finish`,
        busy: 'Please wait…',
        roll: 'Roll dice',
        setup: `Place a free ${getSetupAction()?.piece || 'setup piece'}`,
        cooldown: `Wait ${endTurnRemainingSeconds}s before ending your turn`,
        end: isSetup ? 'Finish your setup turn' : 'End your turn'
    }[state];
    button.setAttribute('aria-label', button.title);
    button.disabled = ['waiting', 'busy', 'setup', 'cooldown'].includes(state);

}

async function onTurnButtonClick() {
    const state = document.getElementById('turnButton')?.dataset.state;
    if (state === 'roll') {
        rolldice();
        return;
    }
    if (state !== 'end') return;
    const confirmed = await showConfirmation('Finish your turn and pass the dice to the next player?', 'End turn', 'Keep playing');
    if (!confirmed || document.getElementById('turnButton')?.dataset.state !== 'end') return;
    markTurnRequestPending();
    socket.emit('catan2_end_turn', { player_id: PLAYER_ID });
}

document.getElementById('turnButton')?.addEventListener('click', onTurnButtonClick);
document.getElementById('undoButton')?.addEventListener('click', () => {
    document.querySelectorAll('#player-tool-select .btn-tool').forEach(button => button.classList.remove('selected'));
    selectedPlayerTool = null;
    undoPlayerLastAction();
});

function canPlayerMoveRobber() {
    return isPlayerPage
        && allPlayersData._robberMoveAvailable === true
        && allPlayersData._robberMovePlayerId === PLAYER_ID;
}

function isCatan2RobberRoller() {
    const roll = allPlayersData.lastDiceRoll;
    return isPlayerPage && roll?.player === PLAYER_ID
        && Array.isArray(roll.dice) && roll.dice[0] + roll.dice[1] === 7;
}


function syncCatan2RobberReminders() {
    if (robberMoveRefreshPending) return;
    if (!isCatan2RobberRoller()) return;
    const roll = allPlayersData.lastDiceRoll;
    const key = `${roll.player}:${roll.dice.join('-')}`;
    if (allPlayersData._pendingDiscards?.[PLAYER_ID]) {
        if (key !== lastRobberSelfPromptKey && !robberSelfDiscardModalOpen) {
            const required = Math.floor((allPlayersData[PLAYER_ID]?.hand?.length || 0) / 2);
            document.getElementById('robberSelfDiscardMessage').textContent = `You have ${required} cards to discard.`;
            lastRobberSelfPromptKey = key;
            robberSelfDiscardModalOpen = true;
            robberSelfDiscardModal?.classList.remove('hidden');
            return;
        }
        return;
    }
}

function isRobberOnBoard() {
    const robber = allPlayersData.robber;
    return Boolean(robber) && robber.q !== 100 && robber.r !== 100;
}

let robberReadyShown = false;
let robberGlowInterval = null;

function updateRobberToolAvailability() {
    if (!isPlayerPage) return;
    const canMove = canPlayerMoveRobber();
    if (canMove && selectedPlayerTool !== 'robber') selectRobberTool(false);
    else if (!canMove && selectedPlayerTool === 'robber') selectedPlayerTool = null;
    syncCatan2RobberReminders();
    if (canMove !== robberReadyShown) {
        robberReadyShown = canMove;
        window.clearInterval(robberGlowInterval);
        robberGlowInterval = canMove && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
            ? window.setInterval(drawBoard, 80)
            : null;
        drawBoard();
    }
}

function drawRobberReadyGlow() {
    const pixel = hexToPixel(allPlayersData.robber.q, allPlayersData.robber.r, offsetX, offsetY);
    const pulse = (Math.sin(Date.now() / 200) + 1) / 2;
    const radius = HEX_SIZE * (0.5 + 0.12 * pulse);
    ctx.save();
    const halo = ctx.createRadialGradient(pixel.x, pixel.y, HEX_SIZE * 0.1, pixel.x, pixel.y, radius * 1.4);
    halo.addColorStop(0, 'rgba(255, 230, 0, 0.95)');
    halo.addColorStop(0.45, 'rgba(255, 140, 0, 0.7)');
    halo.addColorStop(1, 'rgba(255, 40, 0, 0)');
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(pixel.x, pixel.y, radius * 1.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(pixel.x, pixel.y, radius, 0, Math.PI * 2);
    ctx.lineWidth = 6;
    ctx.strokeStyle = '#ffee00';
    ctx.shadowColor = '#ff2a00';
    ctx.shadowBlur = 25 + 20 * pulse;
    ctx.stroke();
    ctx.restore();
}

function isClickOnRobber(mouseX, mouseY) {
    if (!isRobberOnBoard()) return false;
    const pixel = hexToPixel(allPlayersData.robber.q, allPlayersData.robber.r, offsetX, offsetY);
    return Math.hypot(mouseX - pixel.x, mouseY - pixel.y) < HEX_SIZE * 0.42;
}

function selectRobberTool(showNotice = true) {
    selectedPlayerTool = 'robber';
    document.querySelectorAll('#player-tool-select .btn-tool').forEach(button => button.classList.remove('selected'));
    if (showNotice && canPlayerMoveRobber()) showMessage('Click a hex to move the robber.');
}

async function undoPlayerLastAction() {
    if (!canPlayerUndoLastAction()) {
        updateUndoButton();
        return;
    }
    if (allPlayersData._turnPhase === 'setup' || allPlayersData._setupUndoOpen) {
        const step = getSetupUndoAction();
        if (!isPlayerPage || setupPlacementPending || step?.player !== PLAYER_ID) return;
        setupPlacementPending = true;
        updateSetupControls();
        try {
            const response = await fetch('/catan2/setup_undo', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ player_id: PLAYER_ID, setup_index: allPlayersData._setupIndex })
            });
            const result = await response.json();
            if (!response.ok || result.status !== 'success') throw new Error(result.message || 'Could not undo setup placement.');
            selectedPlayerTool = null;
            selectedRoadStartJunction = null;
            await refreshCatanState();
        } catch (error) {
            await refreshCatanState();
            showMessage(error.message, 'error');
        } finally {
            setupPlacementPending = false;
            updateSetupControls();
        }
        return;
    }
        if (!isPlayerPage) return;
    const undoStack = Array.isArray(allPlayersData._undoStack) ? allPlayersData._undoStack : [];

    // Use per-player isolated SQLite undo first if available!
    if ((Number(allPlayersData._playerUndoCount) || 0) > 0 && !undoStack.at(-1)?.serverUndo) {
        progressCardUndoPending = true;
        updateUndoButton();
        try {
            const response = await fetch('/catan2/undo_action', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ player_id: PLAYER_ID })
            });
            const result = await response.json();
            if (!response.ok || result.status !== 'success') {
                throw new Error(result.message || 'Could not undo action.');
            }
            await refreshCatanState();
            showMessage(result.message || 'Undid your last action.');
        } catch (error) {
            await refreshCatanState();
            showMessage(error.message, 'error');
        } finally {
            progressCardUndoPending = false;
            updateUndoButton();
        }
        return;
    }

    if (allPlayersData._currentTurnPlayerId !== PLAYER_ID || undoStack.length === 0) {
        showMessage('No actions to undo in this turn.', 'error');
        updateUndoButton();
        return;
    }


    if (undoStack[undoStack.length - 1]?.serverUndo) {
        progressCardUndoPending = true;
        updateUndoButton();
        try {
            const response = await fetch('/catan2/progress_card/undo', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ player_id: PLAYER_ID })
            });
            const result = await response.json();
            if (!response.ok || result.status !== 'success') throw new Error(result.message || 'Could not undo');
            await refreshCatanState();
            showMessage('Last action undone.');
        } catch (error) {
            await refreshCatanState();
            showMessage(error.message, 'error');
        } finally {
            progressCardUndoPending = false;
            updateUndoButton();
        }
        return;
    }

    if (undoStack.at(-1)?.state?._currentTurnPlayerId !== PLAYER_ID) return;
    const snapshot = undoStack.pop();
    allPlayersData = JSON.parse(JSON.stringify(snapshot.state));
    allPlayersData._undoStack = undoStack;

    if (isCatan2RobberRoller() || allPlayersData._robberPending || allPlayersData.lastDiceRoll?.dice?.[0] + allPlayersData.lastDiceRoll?.dice?.[1] === 7) {
    
        allPlayersData._robberMoveAvailable = true;
        allPlayersData._robberMovePlayerId = PLAYER_ID;
        selectedPlayerTool = 'robber';
    }
    selectedHandCards = [];
    pendingResourceCards = [];
    selectedPlayerTool = null;
    const selectedCardCount = document.getElementById('selectedCardCount');
    if (selectedCardCount) selectedCardCount.textContent = '0';
    updateLargestArmyHolder();
    updateLongestRoadHolder();
    showMessage('Last action undone.');
    drawBoard();
    updatePlayerUI();
    await saveAllPlayerStatesToBackend();
}

function shuffleArray(array) {
    for (let i = array.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [array[i], array[j]] = [array[j], array[i]];
    }
}

function shuffleCells() {
    if (!isGamePage) return;
    if (!boardEditingAllowed) {
        showMessage('Reset the game before editing the board.', 'error');
        return;
    }

    const nonDesertTiles = boardTiles.filter(tile => tile.type !== 'desert');
    const resourceTypes = nonDesertTiles.map(tile => tile.type);
    const assignments = assignBoardValues(nonDesertTiles, resourceTypes, (first, second) => first === second);
    if (!assignments) {
        showMessage('Could not shuffle resources without adjacent matches. Keep the current board or change its resource counts.', 'error');
        return;
    }

    nonDesertTiles.forEach((tile, index) => {
        tile.type = assignments[index];
    });
    saveBuilderState();

    showMessage('Cells shuffled with adjacent matches avoided.');
    drawBoard();
    saveBoardTilesToBackend();
}

function numberTokensConflict(first, second) {
    return first === second || ([6, 8].includes(first) && [6, 8].includes(second));
}

function assignBoardValues(tiles, values, valuesConflict) {
    if (tiles.length !== values.length) return null;

    const coordinateIndices = new Map(tiles.map((tile, index) => [`${tile.q},${tile.r}`, index]));
    const directions = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, -1], [-1, 1]];
    const neighbors = tiles.map(tile => directions
        .map(([deltaQ, deltaR]) => coordinateIndices.get(`${tile.q + deltaQ},${tile.r + deltaR}`))
        .filter(index => index !== undefined));
    const remainingCounts = new Map();
    values.forEach(value => {
        remainingCounts.set(value, (remainingCounts.get(value) || 0) + 1);
    });

    const assignments = new Array(tiles.length).fill(undefined);

    function getCandidates(tileIndex) {
        return [...remainingCounts.entries()]
            .filter(([value, count]) => count > 0 && neighbors[tileIndex].every(neighborIndex =>
                assignments[neighborIndex] === undefined || !valuesConflict(value, assignments[neighborIndex])
            ))
            .map(([value]) => value);
    }

    function assignValues(assignedCount) {
        if (assignedCount === tiles.length) return true;

        let selectedTile = -1;
        let selectedCandidates = null;
        for (let tileIndex = 0; tileIndex < assignments.length; tileIndex++) {
            if (assignments[tileIndex] !== undefined) continue;
            const candidates = getCandidates(tileIndex);
            if (candidates.length === 0) return false;
            if (selectedCandidates === null || candidates.length < selectedCandidates.length) {
                selectedTile = tileIndex;
                selectedCandidates = candidates;
            } else if (candidates.length === selectedCandidates.length && Math.random() < 0.5) {
                selectedTile = tileIndex;
                selectedCandidates = candidates;
            }
        }

        shuffleArray(selectedCandidates);
        for (const value of selectedCandidates) {
            assignments[selectedTile] = value;
            remainingCounts.set(value, remainingCounts.get(value) - 1);
            if (assignValues(assignedCount + 1)) return true;
            remainingCounts.set(value, remainingCounts.get(value) + 1);
            assignments[selectedTile] = undefined;
        }
        return false;
    }

    return assignValues(0) ? assignments : null;
}

function shuffleNumbers() {
    if (!isGamePage) return;
    if (!boardEditingAllowed) {
        showMessage('Reset the game before editing the board.', 'error');
        return;
    }

    const nonDesertTiles = boardTiles.filter(tile => tile.type !== 'desert');
    const numbers = nonDesertTiles.map(tile => tile.number);
    const assignments = assignBoardValues(nonDesertTiles, numbers, numberTokensConflict);
    if (!assignments) {
        showMessage('Could not shuffle numbers without adjacent repeats. Keep the current board or change its tokens.', 'error');
        return;
    }

    nonDesertTiles.forEach((tile, index) => {
        tile.number = assignments[index];
    });
    saveBuilderState();
    showMessage('Numbers shuffled with adjacent repeats avoided.');
    drawBoard();
    saveBoardTilesToBackend();
}

async function saveBoardTilesToBackend() {
    if (!isGamePage || !boardEditingAllowed) {
        showMessage('Reset the game before editing the board.', 'error');
        return false;
    }

    try {
        const boardTilesState = {
            boardTiles: boardTiles.map(tile => ({
                q: tile.q,
                r: tile.r,
                type: tile.type,
                number: tile.number
            })),
        };
        const response = await fetch('/catan2/save_board', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(boardTilesState),
        });
        const result = await response.json();
        if (result.status === 'success') {
            return true;
        } else {
            if (response.status === 409) {
                boardEditingAllowed = false;
                updateBoardEditingUI();
                await loadBoardTilesFromBackend();
            }
            showMessage('Error saving board tiles: ' + result.message, 'error');
            return false;
        }
    } catch (e) {
        showMessage('Network error saving board tiles: ' + e.message, 'error');
        console.error('Error saving board tiles to backend:', e);
        return false;
    }
}

async function loadBoardTilesFromBackend() {
    try {
        const response = await fetch('/catan2/load_board', { cache: 'no-store' });
        const result = await response.json();
        boardEditingAllowed = result.editable === true;
        updateBoardEditingUI();
        if (result.status === 'success' && result.board_state) {
            boardTiles = result.board_state.boardTiles;
            if (builderHistoryStack.length === 0) saveBuilderState();
            //if (!isGamePage) showMessage('Board tiles loaded successfully!');
        } else {
            //showMessage((result.message || "No saved board tiles found.") + ' Displaying default board tiles.', 'info');
            boardTiles = [
                { q: 0, r: -2, type: 'rock', number: 10 },
                { q: 1, r: -2, type: 'sheep', number: 2 },
                { q: 2, r: -2, type: 'wood', number: 9 },
                { q: -1, r: -1, type: 'brick', number: 12 },
                { q: 0, r: -1, type: 'hay', number: 6 },
                { q: 1, r: -1, type: 'rock', number: 4 },
                { q: 2, r: -1, type: 'wood', number: 10 },
                { q: -2, r: 0, type: 'wood', number: 9 },
                { q: -1, r: 0, type: 'sheep', number: 11 },
                { q: 0, r: 0, type: 'desert', number: null },
                { q: 1, r: 0, type: 'brick', number: 3 },
                { q: 2, r: 0, type: 'hay', number: 8 },
                { q: -2, r: 1, type: 'rock', number: 8 },
                { q: -1, r: 1, type: 'hay', number: 3 },
                { q: 0, r: 1, type: 'wood', number: 4 },
                { q: 1, r: 1, type: 'sheep', number: 5 },
                { q: -2, r: 2, type: 'brick', number: 5 },
                { q: -1, r: 2, type: 'sheep', number: 6 },
                { q: 0, r: 2, type: 'hay', number: 11 }
            ];
            if (builderHistoryStack.length === 0) saveBuilderState();
        }
        allJunctions = getAllJunctions();
        allEdges = getAllEdges();
        resizeCanvas();
    } catch (e) {
        boardEditingAllowed = false;
        updateBoardEditingUI();
        //showMessage('Network error loading board tiles: ' + e.message + '. Displaying default board tiles.', 'error');
        console.error('Error loading board tiles from backend:', e);
        boardTiles = [
            { q: 0, r: -2, type: 'rock', number: 10 },
            { q: 1, r: -2, type: 'sheep', number: 2 },
            { q: 2, r: -2, type: 'wood', number: 9 },
            { q: -1, r: -1, type: 'brick', number: 12 },
            { q: 0, r: -1, type: 'hay', number: 6 },
            { q: 1, r: -1, type: 'rock', number: 4 },
            { q: 2, r: -1, type: 'wood', number: 10 },
            { q: -2, r: 0, type: 'wood', number: 9 },
            { q: -1, r: 0, type: 'sheep', number: 11 },
            { q: 0, r: 0, type: 'desert', number: null },
            { q: 1, r: 0, type: 'brick', number: 3 },
            { q: 2, r: 0, type: 'hay', number: 8 },
            { q: -2, r: 1, type: 'rock', number: 8 },
            { q: -1, r: 1, type: 'hay', number: 3 },
            { q: 0, r: 1, type: 'wood', number: 4 },
            { q: 1, r: 1, type: 'sheep', number: 5 },
            { q: -2, r: 2, type: 'brick', number: 5 },
            { q: -1, r: 2, type: 'sheep', number: 6 },
            { q: 0, r: 2, type: 'hay', number: 11 }
        ];
        allJunctions = getAllJunctions();
        allEdges = getAllEdges();
        resizeCanvas();
    }
}

async function saveAllPlayerStatesToBackend(forceSave = false) {
    if (!isGamePage || forceSave) {
        try {
            const response = await fetch('/catan2/save_play_state', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify(allPlayersData),
            });
            const result = await response.json();
            if (result.status === 'success') {
                showMessage(result.message);

                
            } else {
                console.error('Error saving all player states:', result.message);
                showMessage('Error saving all player states: ' + result.message, 'error');
            }
        } catch (e) {
            console.error('Network error saving all player states:', e);
            showMessage('Network error saving all player states: ' + e.message, 'error');
        }
    }

    
    
    
}

async function loadAllPlayerStatesFromBackend() {
    try {
        const query = isPlayerPage && PLAYER_ID ? `?player_id=${encodeURIComponent(PLAYER_ID)}` : '';
        const response = await fetch(`/catan2/load_play_state${query}`, { cache: 'no-store' });

        
        const result = await response.json();
        if (result.status === 'success' && result.play_state) {
            const loadedStates = result.play_state;
            if (result.player_colors) Object.assign(PLAYER_COLORS, result.player_colors);
            for (const pId in loadedStates) {
                if (pId.startsWith('player') && allPlayersData[pId]) {
                    allPlayersData[pId].playerName = shortPlayerName(loadedStates[pId].playerName || `Player ${pId.replace('player', '')}`);
                    allPlayersData[pId].hand = (loadedStates[pId].hand || []).map(resource => resource === 'ore' ? 'rock' : resource);
                    allPlayersData[pId].roads = loadedStates[pId].roads || [];
                    allPlayersData[pId].structures = loadedStates[pId].structures || [];
                    allPlayersData[pId].history = loadedStates[pId].history || [];
                    allPlayersData[pId].longestroad = Number(loadedStates[pId].longestroad) || 0;
                    allPlayersData[pId].longestroadmanual = Number(loadedStates[pId].longestroadmanual) || 0;
                    allPlayersData[pId].largestarmy = Number(loadedStates[pId].largestarmy) || 0;
                    allPlayersData[pId].largestarmymanual = Number(loadedStates[pId].largestarmymanual) || 0;
                    allPlayersData[pId].victory_point = Number(loadedStates[pId].victory_point) || 0;
                    allPlayersData[pId].knightplayed = Number(loadedStates[pId].knightplayed) || 0;
                    allPlayersData[pId].citiesAndKnights = normalizeCitiesAndKnightsState(loadedStates[pId].citiesAndKnights);
                }
            }
            allPlayersData['robber']=loadedStates['robber'] || {q:100,r:100};
            allPlayersData.merchant = loadedStates.merchant || { q: 100, r: 100, owner: null };
            allPlayersData._undoStack = Array.isArray(loadedStates._undoStack) ? loadedStates._undoStack.slice(-10) : [];
            allPlayersData._playerUndoCount = Number(loadedStates._playerUndoCount) || 0;

            allPlayersData._turnOrder = Array.isArray(loadedStates._turnOrder) ? loadedStates._turnOrder : [];
            allPlayersData._currentTurnPlayerId = loadedStates._currentTurnPlayerId || allPlayersData._turnOrder[0] || null;
            allPlayersData._inventorSelection = loadedStates._inventorSelection || null;
            allPlayersData._deserterWaiting = loadedStates._deserterWaiting || null;
            allPlayersData._knightsWon = loadedStates._knightsWon === true;
            allPlayersData._drawnProgressCardPlayers = Array.isArray(loadedStates._drawnProgressCardPlayers)
                ? loadedStates._drawnProgressCardPlayers
                : [];

            if (typeof deserterModalUpdateHook === 'function') {
                deserterModalUpdateHook();
            }

            if (isPlayerPage) {
                const selection = allPlayersData._inventorSelection;
                if (selection?.player === PLAYER_ID && allPlayersData._currentTurnPlayerId === PLAYER_ID) {
                    selectedPlayerTool = 'inventor';
                    inventorFirstTile = selection.first
                        ? boardTiles.find(tile => tile.q === selection.first.q && tile.r === selection.first.r) || selection.first
                        : null;
                } else if (selectedPlayerTool === 'inventor') {
                    selectedPlayerTool = null;
                    inventorFirstTile = null;
                }
            }
            allPlayersData._freeRoads = Number(loadedStates._freeRoads) || 0;
            allPlayersData._freeRoadsPlayerId = loadedStates._freeRoadsPlayerId
                || (allPlayersData._freeRoads > 0 ? loadedStates._currentTurnPlayerId : null);
            allPlayersData._turnRolled = loadedStates._turnRolled === true;
            allPlayersData._gameStarted = loadedStates._gameStarted !== false;
            allPlayersData._turnPhase = loadedStates._turnPhase || null;
            allPlayersData._setupIndex = Number(loadedStates._setupIndex) || 0;
            allPlayersData._setupUndoOpen = loadedStates._setupUndoOpen === true;
            allPlayersData._colorsReady = result.colors_ready !== false;
            allPlayersData._robberMoveAvailable = loadedStates._robberMoveAvailable === true;
            allPlayersData._robberMovePlayerId = loadedStates._robberMovePlayerId || null;
            allPlayersData._pendingDiscards = loadedStates._pendingDiscards || {};

            allPlayersData.lastDiceRoll = loadedStates.lastDiceRoll || null;
            if (!diceRollInProgress) diceHighlightVisible = Boolean(loadedStates.lastDiceRoll);
            allPlayersData.vpAwardLog = Array.isArray(loadedStates.vpAwardLog) ? loadedStates.vpAwardLog : [];
            allPlayersData.activityLog = Array.isArray(loadedStates.activityLog) ? loadedStates.activityLog : [];
            allPlayersData.metropolisOwners = {
                trade: loadedStates.metropolisOwners?.trade || null,
                politics: loadedStates.metropolisOwners?.politics || null,
                science: loadedStates.metropolisOwners?.science || null
            };
            const savedShipPosition = Number.parseInt(loadedStates.barbarianShipPosition, 10);
            allPlayersData.barbarianShipPosition = Number.isFinite(savedShipPosition)
                ? Math.max(0, Math.min(7, savedShipPosition))
                : 0;
        } else {
            showMessage("No saved player states found. Initializing default player states.", 'info');
            allPlayersData = init_player_data;
            allPlayersData._undoStack = [];
            allPlayersData._turnOrder = [];
            allPlayersData._currentTurnPlayerId = null;
        }
        drawBoard();
    } catch (e) {
        showMessage('Network error loading player states: ' + e.message + '. Initializing default player states.', 'error');
        console.error('Error loading player states from backend:', e);
        allPlayersData = init_player_data;
        allPlayersData._undoStack = [];
        allPlayersData._turnOrder = [];
        allPlayersData._currentTurnPlayerId = null;
            allPlayersData._robberMoveAvailable = false;
            allPlayersData._robberMovePlayerId = null;
        allPlayersData._robberMoveAvailable = false;
        allPlayersData._robberMovePlayerId = null;
        drawBoard();
    }
}
async function loadAllStatesFromBackend() {
    console.log("loading data");
    await loadBoardTilesFromBackend();
    await loadAllPlayerStatesFromBackend();
    updateBarbarianShipPosition();
    updateGameStartUI();
    updateLargestArmyHolder();
    updateLongestRoadHolder();
    if (isGamePage) {
        calculatepointsandcards();
        renderVpAwardLog();
        renderActivityLog();
        renderLastGameDiceRoll();
        updateGamePhaseAndMetropolisUI();
    }
    //await loadRobberStateFromBackend();
    drawBoard();
}
async function resetgame()
{
    try {
            const response = await fetch('/catan2/reset_game', {
                cache: 'no-store'
            });
            const result = await response.json();
            if (result.status === 'success') {
                // Immediately reset local player state object so UI clears even if a hook fails
                allPlayersData = JSON.parse(JSON.stringify(init_player_data));
                allPlayersData._undoStack = [];
                allPlayersData._turnOrder = [];
                allPlayersData._currentTurnPlayerId = null;
                allPlayersData._turnRolled = false;
                allPlayersData._gameStarted = false;
                allPlayersData._turnPhase = null;
                selectedHandCards = [];
                pendingResourceCards = [];
                builderHistoryStack = [];
                try {
                    await refreshCatanState();
                } catch (e) {
                    console.warn('refreshCatanState warning after reset:', e);
                }
                drawBoard();
                showMessage(result.message);
            } else {

                console.error('Error reseting game:', result.message);
                showMessage('Error reseting game: ' + result.message, 'error');
            }
        } catch (e) {
            console.error('Network error:', e);
            showMessage('Network error reseting game: ' + e.message, 'error');
        }
}

function getAllJunctions() {
    const junctions = new Map();

    boardTiles.forEach(tile => {
        const rawPixel = hexToRawPixel(tile.q, tile.r);
        const vertices = getHexVertices(rawPixel.x, rawPixel.y, TILE_RADIUS);
        vertices.forEach(v => {
            const id = `${Math.round(v.x)},${Math.round(v.y)}`;
            if (!junctions.has(id)) {
                junctions.set(id, { x: v.x, y: v.y, id: id });
            }
        });
    });
    return Array.from(junctions.values());
}

function getAllEdges() {
    const edges = new Map();

    boardTiles.forEach(tile => {
        const rawPixel = hexToRawPixel(tile.q, tile.r);
        const vertices = getHexVertices(rawPixel.x, rawPixel.y, TILE_RADIUS);
        for (let i = 0; i < 6; i++) {
            const v1 = vertices[i];
            const v2 = vertices[(i + 1) % 6];
            const id1 = `${Math.round(v1.x)},${Math.round(v1.y)}`;
            const id2 = `${Math.round(v2.x)},${Math.round(v2.y)}`;
            const edgeId = [id1, id2].sort().join('-');

            if (!edges.has(edgeId)) {
                edges.set(edgeId, { x1: v1.x, y1: v1.y, x2: v2.x, y2: v2.y, id: edgeId });
            }
        }
    });
    return Array.from(edges.values());
}

function getLongestRoadLength(playerId) {
    const roads = (allPlayersData[playerId].roads || []).map(road => road.edge).filter(Boolean);
    const connections = new Map();

    roads.forEach(edge => {
        const start = `${Math.round(edge.x1)},${Math.round(edge.y1)}`;
        const end = `${Math.round(edge.x2)},${Math.round(edge.y2)}`;
        const id = edge.id || [start, end].sort().join('-');
        if (!connections.has(start)) connections.set(start, []);
        if (!connections.has(end)) connections.set(end, []);
        connections.get(start).push({ id, next: end });
        connections.get(end).push({ id, next: start });
    });

    const blockedJunctions = new Set();
    Object.keys(allPlayersData).forEach(otherPlayerId => {
        if (!otherPlayerId.startsWith('player') || otherPlayerId === playerId) return;
        (allPlayersData[otherPlayerId].structures || []).forEach(structure => {
            if (structure.type === 'house' || structure.type === 'city') {
                blockedJunctions.add(structure.junction.id);
            }
        });
    });

    function walk(junctionId, usedRoads) {
        if (usedRoads.size > 0 && blockedJunctions.has(junctionId)) return 0;
        let longest = 0;
        for (const connection of connections.get(junctionId) || []) {
            if (usedRoads.has(connection.id)) continue;
            usedRoads.add(connection.id);
            longest = Math.max(longest, 1 + walk(connection.next, usedRoads));
            usedRoads.delete(connection.id);
        }
        return longest;
    }

    let longest = 0;
    for (const junctionId of connections.keys()) {
        longest = Math.max(longest, walk(junctionId, new Set()));
    }
    return longest;
}

function updateLongestRoadHolder() {
    const playerIds = ['player1', 'player2', 'player3', 'player4'];
    const lengths = Object.fromEntries(playerIds.map(playerId => [playerId, getLongestRoadLength(playerId)]));
    const highestLength = Math.max(0, ...Object.values(lengths));
    const currentHolder = playerIds.find(playerId => allPlayersData[playerId].longestroad);

    if (currentHolder) {
        if (allPlayersData[currentHolder].longestroadmanual) return;
        const holderLength = lengths[currentHolder];
        if (holderLength >= 5 && highestLength <= holderLength) return;
        if (holderLength < 5) {
            playerIds.forEach(playerId => {
                allPlayersData[playerId].longestroad = 0;
                allPlayersData[playerId].longestroadmanual = 0;
            });
        }
    }
    if (highestLength < 5) return;

    const leaders = playerIds.filter(playerId => lengths[playerId] === highestLength);
    if (leaders.length !== 1) return;

    playerIds.forEach(playerId => {
        allPlayersData[playerId].longestroad = playerId === leaders[0] ? 1 : 0;
        allPlayersData[playerId].longestroadmanual = 0;
    });
}

function areJunctionsAdjacent(firstJunction, secondJunction) {
    return allEdges.some(edge => {
        const startId = `${Math.round(edge.x1)},${Math.round(edge.y1)}`;
        const endId = `${Math.round(edge.x2)},${Math.round(edge.y2)}`;
        return (startId === firstJunction.id && endId === secondJunction.id)
            || (startId === secondJunction.id && endId === firstJunction.id);
    });
}

function hasAdjacentSettlement(junction) {
    return Object.keys(allPlayersData).some(playerId => {
        if (!playerId.startsWith('player')) return false;
        return allPlayersData[playerId].structures.some(structure =>
            (structure.type === 'house' || structure.type === 'city')
            && areJunctionsAdjacent(junction, structure.junction)
        );
    });
}
function isJunctionOnPlayerRoad(playerId, junction) {
    return (allPlayersData[playerId].roads || []).some(({ edge }) => {
        if (!edge) return false;
        const startId = `${Math.round(edge.x1)},${Math.round(edge.y1)}`;
        const endId = `${Math.round(edge.x2)},${Math.round(edge.y2)}`;
        return startId === junction.id || endId === junction.id;
    });
}

function isOpenRoad(road, ownerId) {
    const edge = getBoardRoadEdge(road, allEdges) || road?.edge;
    if (!edge) return false;
    const startId = `${Math.round(edge.x1)},${Math.round(edge.y1)}`;
    const endId = `${Math.round(edge.x2)},${Math.round(edge.y2)}`;
    const roadEdgeId = edge.id || [startId, endId].sort().join('-');

    const isEndpointFree = (junctionId) => {
        // 1. Any settlement, city, or knight at this intersection closes this end
        const hasPieceAtJunction = Object.keys(allPlayersData).some(pId =>
            pId.startsWith('player') &&
            (allPlayersData[pId]?.structures || []).some(s => s.junction?.id === junctionId)
        );
        if (hasPieceAtJunction) return false;

        // 2. Another road owned by the same player at this intersection closes this end
        const hasAnotherOwnerRoad = (allPlayersData[ownerId]?.roads || []).some(otherRoad => {
            const otherEdge = getBoardRoadEdge(otherRoad, allEdges) || otherRoad?.edge;
            if (!otherEdge) return false;
            const oStart = `${Math.round(otherEdge.x1)},${Math.round(otherEdge.y1)}`;
            const oEnd = `${Math.round(otherEdge.x2)},${Math.round(otherEdge.y2)}`;
            const oId = otherEdge.id || [oStart, oEnd].sort().join('-');
            if (oId === roadEdgeId) return false;
            return oStart === junctionId || oEnd === junctionId;
        });
        if (hasAnotherOwnerRoad) return false;

        return true;
    };

    // A road is "open" if at least one of its two endpoints is completely free
    return isEndpointFree(startId) || isEndpointFree(endId);
}

function getTilesAdjacentToJunction(junction) {
    return boardTiles.filter(tile => {
        const rawPixel = hexToRawPixel(tile.q, tile.r);
        return getHexVertices(rawPixel.x, rawPixel.y, TILE_RADIUS).some(vertex =>
            `${Math.round(vertex.x)},${Math.round(vertex.y)}` === junction.id
        );
    });
}

function isRobberAdjacentToJunction(junction) {
    const robber = allPlayersData.robber;
    if (!robber || robber.q === 100 || robber.r === 100) return false;
    return getTilesAdjacentToJunction(junction).some(tile => tile.q === robber.q && tile.r === robber.r);
}


function getRobberVictimChoices(tile) {
    return Object.keys(allPlayersData)
        .filter(playerId => playerId.startsWith('player') && playerId !== PLAYER_ID && isActiveCatanPlayer(playerId))
        .filter(playerId => (allPlayersData[playerId].hand || []).length > 0)
        .filter(playerId => (allPlayersData[playerId].structures || []).some(structure =>
            ['house', 'city'].includes(structure.type) && structure.junction
            && getTilesAdjacentToJunction(structure.junction).some(adjacent => adjacent.q === tile.q && adjacent.r === tile.r)
        ))
        .map(playerId => ({
            value: playerId,
            label: shortPlayerName(allPlayersData[playerId].playerName)
        }));
}

async function chooseRobberVictim(tile) {
    const isBishop = allPlayersData._robberMoveMode === 'bishop';
    allPlayersData._robberMoveMode = null; // Reset immediately so subsequent moves/7s are normal

    const victims = getRobberVictimChoices(tile);

    // If Bishop was played: automatically steal from ALL adjacent opponents without asking
    if (isBishop) {
        if (victims.length === 0) {
            showMessage('Bishop placed: No opponents with cards adjacent to this hex.');
            return;
        }

        await loadAllPlayerStatesFromBackend();
        savePlayerStateToHistory();

        const stolenLog = [];
        for (const victim of victims) {
            const victimId = victim.value;
            const targetHand = allPlayersData[victimId]?.hand || [];
            if (targetHand.length > 0) {
                const randomIndex = Math.floor(Math.random() * targetHand.length);
                const stolenCard = targetHand.splice(randomIndex, 1)[0];
                allPlayersData[PLAYER_ID].hand.push(stolenCard);

                const victimName = allPlayersData[victimId]?.playerName || victimId;
                stolenLog.push(victimName);
                socket.emit('catan2_game_action_log', {
                    pid: PLAYER_ID,
                    message: `stole from ${victimName} using Bishop`,
                    action: 'stole',
                    target_name: victimName
                });
            }
        }

        await saveAllPlayerStatesToBackend(true);
        updatePlayerUI();

        if (stolenLog.length > 0) {
            showMessage(`Bishop: Stole cards from ${stolenLog.join(', ')}.`);
        } else {
            showMessage('Bishop placed (no cards stolen).');
        }
        return;
    }

    // Normal robber move (rolling 7 or Knight attack): prompt for 1 victim
    const choices = victims.length > 0
        ? victims
        : [{ value: 'none', label: 'None (No steal)' }];

    const modal = document.getElementById('progressCardActionModal');
    const title = document.getElementById('progressCardActionTitle');
    const message = document.getElementById('progressCardActionMessage');
    const choicesContainer = document.getElementById('progressCardActionChoices');
    const notesDisplay = document.getElementById('progressCardActionNotes');
    const confirmButton = document.getElementById('confirmProgressCardAction');
    const dropButton = document.getElementById('dropProgressCardAction');
    const cancelButton = document.getElementById('cancelProgressCardAction');

    title.textContent = 'Steal a card';
    message.textContent = victims.length > 0
        ? 'Tap a player to steal a random card:'
        : 'No eligible opponents adjacent to this hex.';
    message.hidden = false;
    if (notesDisplay) notesDisplay.hidden = true;
    const cardImage = document.getElementById('progressCardActionImage');
    if (cardImage) cardImage.hidden = true;
    document.getElementById('progressCardModalBody')?.classList.add('no-card-image');


    // Hide extra modal footer buttons for true 1-click selection
    if (confirmButton) confirmButton.hidden = true;
    if (dropButton) dropButton.hidden = true;
    if (cancelButton) cancelButton.hidden = true;

    choicesContainer.replaceChildren();

    // Show modal and wait for direct tap on player choice
    const selectedVictim = await new Promise(resolve => {
        choices.forEach(choice => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'c2-progress-action-choice';
            button.style.minHeight = '48px';
            button.style.fontSize = '1.05rem';
            button.style.fontWeight = '700';

            const label = document.createElement('span');
            label.textContent = choice.label;
            button.appendChild(label);

            button.addEventListener('click', () => {
                modal.classList.add('hidden');
                if (confirmButton) confirmButton.hidden = false;
                if (dropButton) dropButton.hidden = false;
                if (cancelButton) cancelButton.hidden = false;
                resolve(choice.value);
            });

            choicesContainer.appendChild(button);
        });

        modal.classList.remove('hidden');
    });

    // If "None" was clicked, exit cleanly without stealing
    if (!selectedVictim || selectedVictim === 'none') {
        showMessage('Robber placed (no card stolen).');
        return;
    }

    // Execute steal immediately
    await stealCards(PLAYER_ID, selectedVictim);
}


async function finishRobberMove(tile) {
    const currentRobber = allPlayersData.robber;
    if (currentRobber && currentRobber.q === tile.q && currentRobber.r === tile.r) {
        showMessage('The robber is already on this tile.', 'info');
        return false;
    }

    savePlayerStateToHistory();
    let response;
    try {
        response = await fetch('/catan2/correct_robber', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ q: tile.q, r: tile.r, player_id: PLAYER_ID, _undoStack: allPlayersData._undoStack })
        });
    } catch (error) {
        showMessage(`Could not move the robber: ${error.message}`, 'error');
        return false;
    }
    const result = await response.json();
    if (!response.ok || result.status !== 'success') {
        showMessage(result.message || 'Could not move the robber.', 'error');
        return false;
    }

    const confirmedRobber = result.robber || { q: tile.q, r: tile.r };
    allPlayersData.robber = confirmedRobber;
    allPlayersData._robberMoveAvailable = false;
    allPlayersData._robberMovePlayerId = null;
    selectedPlayerTool = null;
    robberMoveRefreshPending = true;
    updateRobberToolAvailability();
    drawBoard();
    try {
        await refreshCatanState();
    } finally {
        robberMoveRefreshPending = false;
    }
    if (allPlayersData.robber?.q !== confirmedRobber.q || allPlayersData.robber?.r !== confirmedRobber.r
        || canPlayerMoveRobber()) {
        allPlayersData.robber = confirmedRobber;
        allPlayersData._robberMoveAvailable = false;
        allPlayersData._robberMovePlayerId = null;
        updateRobberToolAvailability();
        showMessage('The server has not confirmed the robber move yet.', 'error');
        return false;
    }
    updateRobberToolAvailability();
    return true;
}

function getClosestJunction(px, py, threshold = 20) {
    let closestJunction = null;
    let minDistance = Infinity;

    allJunctions.forEach(junction => {
        const junctionX = junction.x + offsetX;
        const junctionY = junction.y + offsetY;
        const dist = Math.sqrt(Math.pow(px - junctionX, 2) + Math.pow(py - junctionY, 2));
        if (dist < minDistance && dist < threshold) {
            minDistance = dist;
            closestJunction = junction;
        }
    });
    return closestJunction;
}

function getClosestEdge(px, py, threshold = 20, middleOnly = false) {
    let closestEdge = null;
    let minDistance = Infinity;
    let ambiguous = false;

    allEdges.forEach(edge => {
        const edgeX1 = edge.x1 + offsetX;
        const edgeY1 = edge.y1 + offsetY;
        const edgeX2 = edge.x2 + offsetX;
        const edgeY2 = edge.y2 + offsetY;

        const A = px - edgeX1;
        const B = py - edgeY1;
        const C = edgeX2 - edgeX1;
        const D = edgeY2 - edgeY1;

        const dot = A * C + B * D;
        const len_sq = C * C + D * D;
        let param = -1;
        if (len_sq != 0) {
            param = dot / len_sq;
        }
        if (middleOnly && (param < 0.25 || param > 0.75)) return;

        let xx, yy;
        if (param < 0) {
            xx = edgeX1;
            yy = edgeY1;
        } else if (param > 1) {
            xx = edgeX2;
            yy = edgeY2;
        } else {
            xx = edgeX1 + param * C;
            yy = edgeY1 + param * D;
        }

        const dx = px - xx;
        const dy = py - yy;
        const dist = Math.sqrt(dx * dx + dy * dy);

        if (dist >= threshold) return;
        if (Math.abs(dist - minDistance) <= 0.000001) {
            ambiguous = true;
        } else if (dist < minDistance) {
            minDistance = dist;
            closestEdge = edge;
            ambiguous = false;
        }
    });
    return ambiguous ? null : closestEdge;
}

canvas.addEventListener('click', async (event) => {
    if (isPlayerPage && (inventorRequestPending || progressCardUndoPending)) return;
    // Robber moves clear selectedPlayerTool mid-handler, so remember the tool for logging.
    const inventorActive = isPlayerPage && allPlayersData._inventorSelection?.player === PLAYER_ID
        && allPlayersData._currentTurnPlayerId === PLAYER_ID;
    const toolAtClick = inventorActive ? 'inventor' : canPlayerMoveRobber() ? 'robber' : selectedPlayerTool;
    if (toolAtClick === 'robber' || inventorActive) selectedPlayerTool = toolAtClick;

    const rect = canvas.getBoundingClientRect();
    console.log("rect size: "+rect.width+":"+rect.height);
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    const mouseX = (event.clientX - rect.left) * scaleX / boardScale;
    const mouseY = (event.clientY - rect.top) * scaleY / boardScale;

    if (isGamePage) {
        if (gameRobberMovePending) return;
        if (gameRobberMoveSelected) {
            const destination = pixelToHex(mouseX, mouseY, offsetX, offsetY);
            const tile = boardTiles.find(candidate => candidate.q === destination.q && candidate.r === destination.r);
            if (!tile) return;
            gameRobberMovePending = true;
            try {
                const response = await fetch('/catan2/correct_robber', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ q: tile.q, r: tile.r })
                });
                const result = await response.json();
                if (!response.ok || result.status !== 'success') {
                    showMessage(result.message || 'Could not move the robber.', 'error');
                    return;
                }
                allPlayersData.robber = { q: tile.q, r: tile.r };
                gameRobberMoveSelected = false;
                drawBoard();
                await refreshCatanState();
            } catch (error) {
                showMessage('Could not move the robber: ' + error.message, 'error');
            } finally {
                gameRobberMovePending = false;
            }
            return;
        }
        if (isClickOnRobber(mouseX, mouseY)) {
            gameRobberMoveSelected = true;
            selectedTool = null;
            selectedSwapItem1 = null;
            selectedSwapItem2 = null;
            updateBoardEditingUI();
            drawBoard();
            return;
        }
        if (selectedTool === 'swap' && !boardEditingAllowed) {
            showMessage('Reset the game before editing the board.', 'error');
            return;
        }
    }

    if (isPlayerPage && selectedPlayerTool !== 'robber') {
        if (allPlayersData._turnPhase === 'setup') {
            await placeSetupPiece(mouseX, mouseY, 20 * Math.max(scaleX, scaleY) / boardScale);
            return;
        }
        const clickedJunction = getClosestJunction(mouseX, mouseY);
        if (selectedRoadToMove) {
            const movingRoad = selectedRoadToMove;
            const targetEdge = getClosestEdge(mouseX, mouseY, 20, true);
            if (!targetEdge) {
                showMessage('Click near an edge to place the road.', 'error');
                return;
            }
            if (targetEdge.id === getBoardRoadEdge(movingRoad, allEdges)?.id) {
                selectedRoadToMove = null;
                setKnightMenuToolbarLock(false);
                showMessage('Road move cancelled.');
                return;
            }
            const edgeOccupied = Object.keys(allPlayersData).some(playerId =>
                playerId.startsWith('player')
                && (allPlayersData[playerId].roads || []).some(road => getBoardRoadEdge(road, allEdges)?.id === targetEdge.id)
            );
            if (edgeOccupied) {
                showMessage('A road already occupies that edge.', 'error');
                return;
            }

            savePlayerStateToHistory();
            movingRoad.edge = targetEdge;
            selectedRoadToMove = null;
            if (diplomatActive) {
                removeOwnProgressCard('diplomat');
                diplomatActive = false;
            }
            setKnightMenuToolbarLock(false);
            updateLongestRoadHolder();
            showMessage('Road moved with Diplomat.');
            socket.emit('catan2_game_action_log', { pid: PLAYER_ID, message: 'moved a road with Diplomat' });
            drawBoard();
            updatePlayerUI();
            await saveAllPlayerStatesToBackend();
            return;

        }

        if (selectedKnightToMove) {
            const movingKnight = selectedKnightToMove;
            if (!canKnightTakeAction(movingKnight)) {
                selectedKnightToMove = null;
                setKnightMenuToolbarLock(false);
                showMessage('This knight cannot act until your next turn after activation.', 'error');
                return;
            }
            if (!clickedJunction) {
                showMessage('Click an empty intersection connected to one of your roads.', 'error');
                return;
            }
            if (clickedJunction.id === movingKnight.junction.id) {
                selectedKnightToMove = null;
                setKnightMenuToolbarLock(false);
                showMessage('Knight move cancelled.');
                return;
            }

            const junctionOccupied = Object.keys(allPlayersData).some(playerId =>
                playerId.startsWith('player')
                && (allPlayersData[playerId].structures || []).some(structure => structure.junction.id === clickedJunction.id)
            );
            if (junctionOccupied) {
                showMessage('A knight can only move to an unoccupied intersection.', 'error');
                return;
            }
            if (!isJunctionOnPlayerRoad(PLAYER_ID, clickedJunction)) {
                showMessage('Choose an intersection at the end of one of your roads.', 'error');
                return;
            }

            savePlayerStateToHistory();
            movingKnight.junction = clickedJunction;
            movingKnight.active = false;
            selectedKnightToMove = null;
            setKnightMenuToolbarLock(false);
            showMessage('Knight moved and deactivated.');
            socket.emit('catan2_game_action_log', { pid: PLAYER_ID, message: 'moved and deactivated a knight' });
            drawBoard();
            updatePlayerUI();
            await saveAllPlayerStatesToBackend();
            return;
        }

        if (selectedPlayerTool === 'inventor') {
            const clickedHex = pixelToHex(mouseX, mouseY, offsetX, offsetY);
            const clickedTile = boardTiles.find(tile => tile.q === clickedHex.q && tile.r === clickedHex.r);
            if (!clickedTile || !Number.isInteger(clickedTile.number)) {
                showMessage('Click a hex with a number token.', 'error');
                return;
            }
            if (INVENTOR_LOCKED_NUMBERS.has(clickedTile.number)) {
                showMessage('2, 6, 8 and 12 cannot be swapped.', 'error');
                return;
            }
            if (!inventorFirstTile) {
                if (await performInventorAction('select', [clickedTile])) {
                    showMessage(`Number ${clickedTile.number} selected. Click a second number to swap with.`);
                }
                return;
            }
            if (inventorFirstTile.q === clickedTile.q && inventorFirstTile.r === clickedTile.r) return;
            const firstTile = inventorFirstTile;
            await swapNumbersWithInventor(firstTile, clickedTile);
            return;
        }

        if (selectedPlayerTool === 'deserter') {
            const player = allPlayersData[PLAYER_ID];
            const levelName = KNIGHT_LEVEL_NAMES[pendingDeserterLevel];
            const junctionOccupied = clickedJunction && Object.keys(allPlayersData).some(playerId =>
                playerId.startsWith('player')
                && (allPlayersData[playerId].structures || []).some(structure => structure.junction.id === clickedJunction.id)
            );
            if (!clickedJunction || junctionOccupied || !isJunctionOnPlayerRoad(PLAYER_ID, clickedJunction)) {
                showMessage('Click an empty intersection connected to your road.', 'error');
                return;
            }
            if (!levelName || updatePlayerKnightLevelCounts(player)[levelName] >= 2) {
                showMessage(`Both ${levelName || ''} knights are already on the board.`, 'error');
                return;
            }
            savePlayerStateToHistory();
            const isActiveKnight = Boolean(pendingDeserterActive);
            player.structures.push({
                type: 'knight',
                knightLevel: pendingDeserterLevel,
                active: isActiveKnight,
                activatedThisTurn: isActiveKnight,
                junction: clickedJunction,
                owner: PLAYER_ID
            });
            updatePlayerKnightLevelCounts(player);
            allPlayersData._deserterWaiting = null;
            selectedPlayerTool = null;
            pendingDeserterLevel = null;
            pendingDeserterActive = false;

            const activeLabel = isActiveKnight ? 'active ' : '';
            socket.emit('catan2_game_action_log', {
                pid: PLAYER_ID,
                message: `placed a free ${activeLabel}${levelName} knight with Deserter`,
                piece: 'knight',
                action: 'placed'
            });
            drawBoard();
            updatePlayerUI();
            await saveAllPlayerStatesToBackend(true);
            showMessage(`Free ${activeLabel}${levelName} knight placed!`);
            return;
        }


        const clickedKnight = clickedJunction
            ? (allPlayersData[PLAYER_ID].structures || []).find(structure =>
                structure.type === 'knight' && structure.junction.id === clickedJunction.id
            )
            : null;
        if (clickedKnight && selectedPlayerTool !== 'merchant') {
            selectedPlayerTool = null;
            document.querySelectorAll('#player-tool-select .btn-tool').forEach(button => {
                button.classList.remove('selected');
            });
            openKnightActionMenu(clickedKnight);
            return;
        }

        const clickedCity = clickedJunction
            ? (allPlayersData[PLAYER_ID].structures || []).find(structure =>
                structure.type === 'city' && structure.junction.id === clickedJunction.id
            )
            : null;
        if (clickedCity && selectedPlayerTool !== 'wall' && selectedPlayerTool !== 'merchant') {
            selectedPlayerTool = null;
            document.querySelectorAll('#player-tool-select .btn-tool').forEach(button => button.classList.remove('selected'));
            openBoardPieceActionMenu('city', clickedCity);
            return;
        }

        const clickedEdge = getClosestEdge(mouseX, mouseY, 14, true);
        if (diplomatActive && clickedEdge && selectedPlayerTool !== 'merchant') {
            // Find if any player owns a road on this clicked edge
            const roadOwnerId = Object.keys(allPlayersData).find(playerId =>
                playerId.startsWith('player')
                && (allPlayersData[playerId].roads || []).some(road => (getBoardRoadEdge(road, allEdges)?.id || road.edge?.id) === clickedEdge.id)
            );
            if (!roadOwnerId) return;

            const targetRoad = (allPlayersData[roadOwnerId].roads || []).find(
                road => (getBoardRoadEdge(road, allEdges)?.id || road.edge?.id) === clickedEdge.id
            );

            // Clicking a closed road does nothing! Only open roads are interactive.
            if (!targetRoad || !isOpenRoad(targetRoad, roadOwnerId)) {
                return;
            }

            selectedPlayerTool = null;
            document.querySelectorAll('#player-tool-select .btn-tool').forEach(button => button.classList.remove('selected'));
            if (roadOwnerId === PLAYER_ID) {
                openBoardPieceActionMenu('road', targetRoad, PLAYER_ID);
            } else {
                openBoardPieceActionMenu('opponent-road', targetRoad, roadOwnerId);
            }
            return;
        }

    }

    let actionSuccessful = false;

    if (isGamePage) {
        if (selectedTool === 'swap') {
            const clickedHex = pixelToHex(mouseX, mouseY, offsetX, offsetY);
            const clickedTile = boardTiles.find(t => t.q === clickedHex.q && t.r === clickedHex.r);

            if (clickedTile) {
                const isNumberClick = isPointInNumberCircle(mouseX, mouseY, clickedTile, offsetX, offsetY);
                const currentSelectionType = isNumberClick ? 'number' : 'tile';

                if (clickedTile.type === 'desert' && isNumberClick) {
                    showMessage('Cannot swap numbers on a desert tile.', 'error');
                } else if (!selectedSwapItem1) {
                    selectedSwapItem1 = { type: currentSelectionType, tile: clickedTile };
                    showMessage(`First ${currentSelectionType} selected. Click another ${currentSelectionType} to swap.`);
                } else if (selectedSwapItem1.tile.q === clickedTile.q && selectedSwapItem1.tile.r === clickedTile.r) {
                    showMessage(`${selectedSwapItem1.type} deselected. Start new selection.`, 'info');
                    selectedSwapItem1 = null;
                    selectedSwapItem2 = null;
                } else if (selectedSwapItem1.type !== currentSelectionType) {
                    showMessage(`Cannot swap a ${selectedSwapItem1.type} with a ${currentSelectionType}. Please select two of the same type.`, 'error');
                    selectedSwapItem1 = { type: currentSelectionType, tile: clickedTile };
                    selectedSwapItem2 = null;
                } else {
                    selectedSwapItem2 = { type: currentSelectionType, tile: clickedTile };

                    if (selectedSwapItem1.type === 'number') {
                        const tempNumber = selectedSwapItem1.tile.number;
                        selectedSwapItem1.tile.number = selectedSwapItem2.tile.number;
                        selectedSwapItem2.tile.number = tempNumber;
                        showMessage('Numbers swapped successfully!');
                    } else if (selectedSwapItem1.type === 'tile') {
                        const tempType = selectedSwapItem1.tile.type;
                        const tempNumber = selectedSwapItem1.tile.number;

                        selectedSwapItem1.tile.type = selectedSwapItem2.tile.type;
                        selectedSwapItem1.tile.number = selectedSwapItem2.tile.number;

                        selectedSwapItem2.tile.type = tempType;
                        selectedSwapItem2.tile.number = tempNumber;
                        showMessage('Tiles swapped successfully!');
                    }
                    actionSuccessful = true;
                    selectedSwapItem1 = null;
                    selectedSwapItem2 = null;
                }
            } else {
                showMessage('Click on a resource tile to select for swap.', 'error');
                selectedSwapItem1 = null;
                selectedSwapItem2 = null;
            }
        }
    } else if (isPlayerPage) {
        if (selectedPlayerTool === 'house') {
            const houseCount = (allPlayersData[PLAYER_ID].structures || []).filter(
                structure => structure.type === 'house'
            ).length;
            if (houseCount >= PLAYER_PIECE_LIMITS.house) {
                showMessage('You have no houses left. Upgrade one of your houses to a city before building another.', 'error');
                return;
            }
            
            const clickedJunction = getClosestJunction(mouseX, mouseY);
            if (clickedJunction) {
                let existingStructure = false;
                for (const pId in allPlayersData) {
                    if (pId.startsWith('player')){
                        if (allPlayersData[pId].structures.some(s => s.junction.id === clickedJunction.id)) {
                            existingStructure = true;
                            break;
                        }
                    }
                }

                if (existingStructure) {
            const cityCount = (allPlayersData[PLAYER_ID].structures || []).filter(
                structure => structure.type === 'city'
            ).length;
            if (cityCount >= PLAYER_PIECE_LIMITS.city) {
                showMessage('You have already placed all 4 cities.', 'error');
                return;
            }

                    showMessage('A structure already exists here.', 'error');
                } else if (hasAdjacentSettlement(clickedJunction)) {
                    showMessage('A house or city must be at least two intersections away from another settlement.', 'error');
                } else {
                    //function to add items to the board
                    if(checkAndDeductCards(PLAYER_ID,selectedPlayerTool,true))
                    {
                        allPlayersData[PLAYER_ID].structures.push({ type: selectedPlayerTool, junction: clickedJunction, owner: PLAYER_ID });
                        showMessage(`${selectedPlayerTool} placed!`);
                        updatePlayerUI();
                        actionSuccessful = true;
                    }
                }
            } else {
                showMessage('Click near a junction to place a house.', 'error');
            }
        } else if (selectedPlayerTool === 'city') {
            const clickedJunction = getClosestJunction(mouseX, mouseY);
            if (clickedJunction) {
                const existingHouse = allPlayersData[PLAYER_ID].structures.find(s => s.junction.id === clickedJunction.id && s.type === 'house' && s.owner === PLAYER_ID);
                if (existingHouse) {
                    if(checkAndDeductCards(PLAYER_ID,selectedPlayerTool,true))
                    {
                        existingHouse.type = 'city';
                        showMessage(`${selectedPlayerTool} placed!`);
                        updatePlayerUI();
                        actionSuccessful = true;
                    }
                } else {
                    showMessage('You must have a house here to build a city.', 'error');
                }
            } else {
                showMessage('Click near a junction with your house to build a city.', 'error');
            }
        } else if (selectedPlayerTool === 'knight') {
            const clickedJunction = getClosestJunction(mouseX, mouseY);
            if (!clickedJunction) {
                showMessage('Click near an empty road intersection to place a knight.', 'error');
            } else {
                const junctionOccupied = Object.keys(allPlayersData).some(playerId =>
                    playerId.startsWith('player')
                    && (allPlayersData[playerId].structures || []).some(structure => structure.junction.id === clickedJunction.id)
                );
                if (junctionOccupied) {
                    showMessage('A knight must be placed on an empty intersection.', 'error');
                } else if (!isJunctionOnPlayerRoad(PLAYER_ID, clickedJunction)) {
                    showMessage('A knight must be placed at an intersection connected to your road.', 'error');
                } else {
                    const player = allPlayersData[PLAYER_ID];
                    const knightCounts = updatePlayerKnightLevelCounts(player);
                    if (knightCounts.basic >= 2) {
                        showMessage('You have already placed both basic knights.', 'error');
                    } else if (checkAndDeductCards(PLAYER_ID, selectedPlayerTool, true)) {
                        player.structures.push({
                            type: 'knight',
                            knightLevel: 1,
                            active: false,
                            junction: clickedJunction,
                            owner: PLAYER_ID
                        });
                        updatePlayerKnightLevelCounts(player);
                        showMessage('Knight placed.');
                        updatePlayerUI();
                        actionSuccessful = true;
                    }
                }
            }
        } else if (selectedPlayerTool === 'road') {
            if (allPlayersData[PLAYER_ID].roads.filter(road => getBoardRoadEdge(road, allEdges)).length >= PLAYER_PIECE_LIMITS.road) {
                showMessage('You have already placed all 15 roads.', 'error');
                return;
            }
            const clickedEdge = getClosestEdge(mouseX, mouseY, 20, true);
            if (clickedEdge) {
                let existingRoad = false;
                for (const pId in allPlayersData) {
                    if (pId.startsWith('player')){
                        if ((allPlayersData[pId].roads || []).some(road => getBoardRoadEdge(road, allEdges)?.id === clickedEdge.id)) {
                            existingRoad = true;
                            break;
                        }
                    }
                }

                if (existingRoad) {
                    showMessage('A road already exists here.', 'error');
                } else {
                    if(checkAndDeductCards(PLAYER_ID,selectedPlayerTool,true))
                    {
                        allPlayersData[PLAYER_ID].roads.push({ edge: clickedEdge, owner: PLAYER_ID });
                        updateLongestRoadHolder();
                        showMessage(`${selectedPlayerTool} placed!`);
                        updatePlayerUI();
                        actionSuccessful = true;
                    }
                }
            } else {
                showMessage('Click near the middle of an edge to place a road.', 'error');
            }
        } else if (selectedPlayerTool === 'wall') {
            const clickedJunction = getClosestJunction(mouseX, mouseY);
            if (clickedJunction) {
                const player = allPlayersData[PLAYER_ID];
                player.citiesAndKnights = normalizeCitiesAndKnightsState(player.citiesAndKnights);
                const city = (player.structures || []).find(structure =>
                    structure.type === 'city' && structure.junction.id === clickedJunction.id
                );
                if (!city) {
                    showMessage('A wall can only be built around one of your cities.', 'error');
                    return;
                }
                if (city.hasWall) {
                    showMessage('This city already has a wall.', 'error');
                    return;
                }
                if (updatePlayerCityWallCount(player) >= 3) {
                    showMessage('You have already built the maximum city walls.', 'error');
                    return;
                }
                if (checkAndDeductCards(PLAYER_ID, selectedPlayerTool, true)) {
                    city.hasWall = true;
                    updatePlayerCityWallCount(player);
                    showMessage('Wall built around your city.');
                    updatePlayerUI();
                    actionSuccessful = true;
                }
            } else {
                showMessage('Click near a junction to build a wall.', 'error');
            }
        } else if (selectedPlayerTool === 'merchant') {
            const clickedHex = pixelToHex(mouseX, mouseY, offsetX, offsetY);
            const clickedTile = boardTiles.find(tile => tile.q === clickedHex.q && tile.r === clickedHex.r);
            const merchantCards = allPlayersData[PLAYER_ID].citiesAndKnights.progressCards;
            const cardIndex = merchantCards.indexOf('merchant');
            if (clickedTile && cardIndex !== -1) {
                savePlayerStateToHistory();
                merchantCards.splice(cardIndex, 1);
                allPlayersData.merchant = {
                    q: clickedTile.q,
                    r: clickedTile.r,
                    owner: PLAYER_ID
                };
                showMessage(`Merchant placed on ${clickedTile.type}.`);
                updatePlayerUI();
                actionSuccessful = true;
            } else if (cardIndex === -1) {
                selectedPlayerTool = null;
                showMessage('Merchant card is no longer in your hand.', 'error');
            } else {
                showMessage('Click a hex to place the Merchant.', 'error');
            }
        } else if (selectedPlayerTool === 'robber') {
            if (!canPlayerMoveRobber()) {
                showMessage('The robber can be moved after you roll a 7 or use an active knight to attack.', 'error');
                return;
            }
            const clickedHex = pixelToHex(mouseX, mouseY, offsetX, offsetY);
            const clickedTile = boardTiles.find(t => t.q === clickedHex.q && t.r === clickedHex.r);
            if (clickedTile) {
                if (await finishRobberMove(clickedTile)) {
                    showMessage(`Robber moved to ${clickedTile.type} tile.`);
                    actionSuccessful = true;
                }
            } else {
                showMessage('Click on a tile to move the robber.', 'error');
            }
        }
    }

        if (actionSuccessful) {
        if (isPlayerPage) {
            const actionMessages = {
                house: 'built a house',
                city: 'upgraded a house to a city',
                road: 'built a road',
                wall: 'built a wall',
                knight: 'placed a knight',
                merchant: 'played merchant',
                robber: 'moved the robber'
            };
            if (actionMessages[toolAtClick]) {
                socket.emit('catan2_game_action_log', {
                    pid: PLAYER_ID, message: actionMessages[toolAtClick], piece: toolAtClick,
                    action: toolAtClick === 'city' ? 'upgraded' : toolAtClick === 'knight' ? 'placed'
                        : toolAtClick === 'robber' ? 'moved' : toolAtClick === 'merchant' ? 'played' : 'built'
                });
            }
            if (toolAtClick === 'merchant') {
                const merchantTile = boardTiles.find(tile => tile.q === allPlayersData.merchant?.q && tile.r === allPlayersData.merchant?.r);
                socket.emit('catan2_progress_card_played', { pid: PLAYER_ID, card: 'merchant', target: merchantTile?.type || null });
            }

            // Always clear tool state when robber or merchant placement completes
            if (toolAtClick === 'robber' || toolAtClick === 'merchant') {
                selectedPlayerTool = null;
            }

            // 🎯 TRIGGER STEAL: Immediately prompt to choose victim after robber moves!
            if (toolAtClick === 'robber') {
                await chooseRobberVictim(allPlayersData.robber);
            } else {
                await saveAllPlayerStatesToBackend();
            }
        } else if (isGamePage) {
            saveBuilderState();
            await saveBoardTilesToBackend();
        }
    }

    drawBoard();
});

if (isGamePage) {
    document.querySelectorAll('#boardTools .map-tool').forEach(button => { button.dataset.label = button.title; });
    document.getElementById('boardTools').addEventListener('click', async (event) => {
        const target = event.target.closest('.map-tool[data-tool]');
        if (!target || target.disabled) return;
        const tool = target.dataset.tool;

        if (tool === 'swap') {
            selectedTool = selectedTool === 'swap' ? null : 'swap';
            selectedSwapItem1 = null;
            selectedSwapItem2 = null;
            showMessage(selectedTool === 'swap' ? 'Swap mode: select two tiles or two numbers.' : 'Swap mode off.');
        } else if (tool === 'undo') {
            undoBuilderLastAction();
        } else if (tool === 'shuffle-cells') {
            shuffleCells();
        } else if (tool === 'shuffle-numbers') {
            shuffleNumbers();
        } else if (tool === 'reset-game') {
            const shouldReset = await confirmReset();
            if (shouldReset) {
                await resetgame();
            }
            //if (await confirmReset()) await resetgame();
        }
        updateBoardEditingUI();
        drawBoard();
    });
}

if (isPlayerPage) {
    const boardPieceActionModal = document.getElementById('boardPieceActionModal');
    boardPieceActionModal.addEventListener('click', async event => {
        if (event.target.closest('#cancelBoardPieceAction') || event.target === boardPieceActionModal) {
            closeBoardPieceActionMenu();
            return;
        }
        const actionButton = event.target.closest('[data-board-piece-action]');
        if (!actionButton) return;
        await applyBoardPieceAction(actionButton.dataset.boardPieceAction);
    });

    const knightActionModal = document.getElementById('knightActionModal');
    knightActionModal.addEventListener('click', async event => {
        // Clicking outside the modal content closes it cleanly
        if (event.target === knightActionModal || event.target.closest('#cancelKnightAction')) {
            knightActionModal.classList.add('hidden');
            selectedKnightActionTarget = null;
            setKnightMenuToolbarLock(false);
            return;
        }


        const actionButton = event.target.closest('[data-knight-action]');
        if (!actionButton || actionButton.disabled) return;
      
        if (actionButton.dataset.knightAction === 'attack') {
            const attackingKnight = selectedKnightActionTarget;
            if (!canKnightTakeAction(attackingKnight) || !isRobberAdjacentToJunction(attackingKnight.junction)) return;

            savePlayerStateToHistory();
            
            // 1. Deactivate knight
            attackingKnight.active = false;

            // 2. Arm robber move flags
            allPlayersData._robberMoveAvailable = true;
            allPlayersData._robberMovePlayerId = PLAYER_ID;
            
            // 3. Explicitly select the robber tool so the glow stays on!
            selectedPlayerTool = 'robber';

            selectedKnightActionTarget = null;
            knightActionModal.classList.add('hidden');
            setKnightMenuToolbarLock(false);

            showMessage('Knight attacked! Click a hex on the board to move the robber.');
            socket.emit('catan2_game_action_log', { pid: PLAYER_ID, message: 'used an active knight to drive away the robber' });

            // 4. Update UI and draw the persistent robber glow
            updateRobberToolAvailability();
            drawBoard();
            updatePlayerUI();

            // 5. Force save state with the robber move flags intact
            await saveAllPlayerStatesToBackend(true);
            return;
        }

        if (actionButton.dataset.knightAction === 'move') {
            if (!canKnightTakeAction(selectedKnightActionTarget)) return;
            selectedKnightToMove = selectedKnightActionTarget;
            selectedKnightActionTarget = null;
            knightActionModal.classList.add('hidden');
            showMessage('Click an empty intersection at the end of one of your roads. Press Escape to cancel.');
            return;
        }
        await applyKnightAction(actionButton.dataset.knightAction);
    });

    window.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        if (selectedPlayerTool === 'inventor') {
            void undoPlayerLastAction();
            return;
        }
        if (selectedPlayerTool === 'deserter') {
            selectedPlayerTool = null;
            inventorFirstTile = null;
            pendingDeserterLevel = null;
            drawBoard();
            showMessage('Progress card cancelled. The card stays in your hand.');
            return;
        }
        if (selectedRoadToMove) {
            selectedRoadToMove = null;
            diplomatActive = false;
            setKnightMenuToolbarLock(false);
            showMessage('Road move cancelled. Diplomat card remains in your hand.');
            return;
        }
        if (diplomatActive) {
            diplomatActive = false;
            showMessage('Diplomat cancelled. Card remains in your hand.');
            return;
        }

        if (!selectedKnightToMove) return;
        selectedKnightToMove = null;
        setKnightMenuToolbarLock(false);
        showMessage('Knight action cancelled.');
    });

    document.getElementById('player-tool-select').addEventListener('click', (event) => {
        const target = event.target.closest('.btn-tool');
        if (!target || target.disabled) return;

        const toolbarButtons = document.querySelectorAll('#player-tool-select .btn-tool');
        const toolMessages = {
            house: 'Place a settlement',
            city: 'Upgrade to city',
            road: 'Place a road',
            wall: 'Build city wall',
            knight: 'Place a knight',
            robber: 'Move robber and steal'
        };

        if (target.classList.contains('selected')) {
            if (messageBox.querySelector('span')?.textContent === toolMessages[selectedPlayerTool]) {
                dismissPlayerMessage();
            }
            target.classList.remove('selected');
            selectedPlayerTool = null;
            return;
        }

        toolbarButtons.forEach(btn => btn.classList.remove('selected'));
        target.classList.add('selected');
        selectedPlayerTool = target.dataset.tool;
        if (toolMessages[selectedPlayerTool]) showMessage(toolMessages[selectedPlayerTool]);
    });

    const playerStatsModal = document.getElementById('playerStatsModal');
    if (playerStatsModal) {
        playerStatsModal.addEventListener('click', (event) => {
            // Clicking on the backdrop closes the modal
            if (event.target === playerStatsModal) {
                closePlayerStatsModal();
            }
        });
        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && !playerStatsModal.classList.contains('hidden')) {
                closePlayerStatsModal();
            }
        });
    }





    const resourceCardButtons = document.querySelectorAll('.resource-card');
    resourceCardButtons.forEach(button => {
        button.addEventListener('click', () => {
            if (allPlayersData._turnPhase === 'setup') return;
            if (selectedHandCards.length > 0) {
                showMessage('Clear your hand selection before taking new resources.');
                return;
            }
            pendingResourceCards.push(button.dataset.resourceType);
            updateResourceSelectionTray('take');
        });
    });

    document.getElementById('clearResourceSelection').addEventListener('click', clearResourceSelection);

    document.getElementById('confirmResourceSelection').addEventListener('click', () => {
        if (document.getElementById('resourceSelectionTray').dataset.mode === 'drop') {
            transferOrDropSelectedCards(PLAYER_ID, 'NA');
        } else {
            commitPendingResourceCards();
        }
    });

    const progressCardButton = document.getElementById('progressCardButton');
    const progressCardModal = document.getElementById('progressCardModal');
    const discardProgressCardModal = document.getElementById('discardProgressCardModal');
    const discardProgressCardList = document.getElementById('discardProgressCardList');

    document.querySelectorAll('[data-progress-book]').forEach(bookButton => {
        bookButton.addEventListener('click', () => openProgressBookActionMenu(bookButton.dataset.progressBook));
    });
    const progressBookActionModal = document.getElementById('progressBookActionModal');
    progressBookActionModal.addEventListener('click', event => {
        if (event.target === progressBookActionModal || event.target.closest('#cancelProgressBookUpgrade')) {
            closeProgressBookActionMenu();
        }
    });
    document.getElementById('confirmProgressBookUpgrade').addEventListener('click', async () => {
        const track = selectedProgressBookTrack;
        closeProgressBookActionMenu();
        if (track) await upgradeProgressBook(track);
    });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !progressBookActionModal.classList.contains('hidden')) {
            closeProgressBookActionMenu();
        }
    });

    function openProgressCardDeckChoices() {
        progressCardModal.classList.remove('hidden');
    }

    function openProgressCardDiscardChoices() {
        const progressCards = allPlayersData[PLAYER_ID].citiesAndKnights.progressCards;
        discardProgressCardList.replaceChildren();
        progressCards.forEach((_, index) => {
            const discardButton = document.createElement('button');
            discardButton.type = 'button';
            discardButton.className = 'c2-progress-discard-choice';

            const cardName = progressCards[index] || 'progress';
            const cardLabel = document.createElement('span');
            cardLabel.className = 'c2-discard-card-label';
            cardLabel.textContent = `Discard ${cardName.replaceAll('_', ' ')}`;

            discardButton.style.backgroundImage = `url('${resolveProgressCardImageUrl(cardName)}')`;
            discardButton.appendChild(cardLabel);
            discardButton.addEventListener('click', async () => {
                savePlayerStateToHistory();
                progressCards.splice(index, 1);
                allPlayersData[PLAYER_ID].citiesAndKnights.pendingProgressReplacement = true;
                allPlayersData[PLAYER_ID].citiesAndKnights.pendingDiscardedProgressCard = cardName;
                discardProgressCardModal.classList.add('hidden');
                updatePlayerUI();
                await saveAllPlayerStatesToBackend();
                openProgressCardDeckChoices();

            });
            discardProgressCardList.appendChild(discardButton);
        });
        discardProgressCardModal.classList.remove('hidden');
    }

    progressCardButton.addEventListener('click', async () => {
        const player = allPlayersData[PLAYER_ID];
        const progressCards = player?.citiesAndKnights?.progressCards || [];
        
        // 1. Discard flow if hand is full
        if (progressCards.length >= 4) {
            openProgressCardDiscardChoices();
            return;
        }

        // 2. Identify active rolled deck based on event die
        const lastRoll = allPlayersData.lastDiceRoll;
        const eventDie = lastRoll?.event_die;
        const eventToTrack = {
            'yellow_city': 'trade',
            'blue_city': 'politics',
            'green_city': 'science'
        };
        const activeTrack = eventToTrack[eventDie];

        // If Catan was defended and you are entitled to a card choice
        if (eventDie === 'black_ship' && allPlayersData._knightsWon === true) {
            openProgressCardDeckChoices(); // Automatically opens the 3-colored deck popup choices!
            return;
        }

        if (!activeTrack) return;

                // 3. Draw card automatically from the rolled category
        try {
            progressCardButton.disabled = true; // Prevent rapid double-clicks
            const response = await fetch('/catan2/progress_card/draw', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ player_id: PLAYER_ID, deck: activeTrack })
            });
            const result = await response.json();
            if (!response.ok) {
                progressCardButton.disabled = false;
                throw new Error(result.message || 'Could not draw progress card.');
            }
            await loadAllPlayerStatesFromBackend();
            updatePlayerUI();
            updateCitiesAndKnightsTracker(); // Immediately dims and disables the button for this player


        } catch (err) {
            showMessage(err.message || 'Error drawing progress card.', 'error');
        }
    });


    document.querySelectorAll('[data-progress-track]').forEach(deckButton => {
        deckButton.addEventListener('click', async () => {
            const track = deckButton.dataset.progressTrack;
            if (!['trade', 'politics', 'science'].includes(track)) return;

            const progressCards = allPlayersData[PLAYER_ID].citiesAndKnights.progressCards;
            if (progressCards.length >= 4) {
                progressCardModal.classList.add('hidden');
                openProgressCardDiscardChoices();
                return;
            }

            progressCardModal.classList.add('hidden');
            const response = await fetch('/catan2/progress_card/draw', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ player_id: PLAYER_ID, deck: track })
            });
            const result = await response.json();
            if (!response.ok) {
                showMessage(result.message || 'Could not draw a progress card.', 'error');
                return;
            }

            await loadAllPlayerStatesFromBackend();
            updatePlayerUI();
            if (result.auto_played_vp) {
                showMessage(`Drew ${formatCardName(result.card)}! Automatically revealed for +1 Victory Point!`);
            } else {
                showMessage(`Drew a ${track[0].toUpperCase()}${track.slice(1)} progress card.`);
            }

        });
    });

    document.getElementById('cancelProgressCardChoice').addEventListener('click', async () => {
        progressCardModal.classList.add('hidden');
        const state = allPlayersData[PLAYER_ID].citiesAndKnights;
        if (state.pendingProgressReplacement) {
            state.pendingProgressReplacement = false;
            state.pendingDiscardedProgressCard = null;
            await saveAllPlayerStatesToBackend();
            socket.emit('catan2_game_action_log', { pid: PLAYER_ID, message: 'dropped a progress card', action: 'progress_drop' });
        }
    });
    document.getElementById('cancelProgressCardDiscard').addEventListener('click', () => {
        discardProgressCardModal.classList.add('hidden');
    });
    document.querySelector('.player-decks-section').addEventListener('click', async (event) => {
        const target = event.target.closest('button');
        if (!target || target.disabled) return;
        if (target.dataset.handAction === 'drop') {
            await transferOrDropSelectedCards(PLAYER_ID, 'NA');
            return;
        }
        if (target.dataset.handAction === 'clear') {
            clearResourceSelection('drop');
            return;
        }
        if (target.classList.contains('transfer-btn')) {
            const targetPlayerId = target.dataset.targetPlayer;
            if (selectedHandCards.length === 0) {
                const targetPlayerName = allPlayersData[targetPlayerId] ? allPlayersData[targetPlayerId].playerName : targetPlayerId;
                const confirmed = await showConfirmation(`Are you sure you want to steal from ${targetPlayerName}?`);
                if (confirmed) {
                    await stealCards(PLAYER_ID, targetPlayerId);
                } else {
                    showMessage('No stealing done.');
                }
            } else {
                let confirmationMessage = '';
                const targetPlayerName = allPlayersData[targetPlayerId] ? allPlayersData[targetPlayerId].playerName : targetPlayerId;
                confirmationMessage = `Are you sure you want to transfer ${selectedHandCards.length} selected card(s) to ${targetPlayerName}?`;

                const confirmed = await showConfirmation(confirmationMessage);
                if (confirmed) {
                    await transferOrDropSelectedCards(PLAYER_ID, targetPlayerId);
                } else {
                    showMessage('Card transfer/drop cancelled.');
                }
            }

            
        }
    });

    
}

function checkAndDeductCards(playerId, actionType, recordUndo = false) {
    if (allPlayersData._turnPhase === 'setup') return false;
    if (actionType === 'road' && allPlayersData._freeRoads > 0
        && allPlayersData._freeRoadsPlayerId === playerId
        && allPlayersData._currentTurnPlayerId === playerId) {
        if (recordUndo) savePlayerStateToHistory();
        allPlayersData._freeRoads--;
        return true;
    }
    const player = allPlayersData[playerId];
    const hasEngineerFreeWall = actionType === 'wall' && (
        player?.citiesAndKnights?.engineerActive === true
        || (allPlayersData._freeWalls > 0 && allPlayersData._freeWallsPlayerId === playerId)
    );
    if (hasEngineerFreeWall) {
        if (recordUndo) savePlayerStateToHistory();
        if (player?.citiesAndKnights) player.citiesAndKnights.engineerActive = false;
        allPlayersData._freeWalls = 0;
        allPlayersData._freeWallsPlayerId = null;
        return true;
    }
    const hasMedicineDiscount = actionType === 'city' && (
        player?.citiesAndKnights?.medicineActive === true
        || allPlayersData._medicineActivePlayerId === playerId
    );
    const playerHand = allPlayersData[playerId].hand;
    const requiredCards = hasMedicineDiscount ? { rock: 2, hay: 1 } : CARD_COSTS[actionType];
    
    if (!requiredCards) {
        console.error(`Unknown action type: ${actionType}`);
        return false;
    }

    // Create a temporary count of cards in the player's hand
    const currentHandCounts = {};
    playerHand.forEach(card => {
        currentHandCounts[card] = (currentHandCounts[card] || 0) + 1;
    });

    // Check if player has enough cards
    for (const resourceType in requiredCards) {
        const requiredCount = requiredCards[resourceType];
        const availableCount = currentHandCounts[resourceType] || 0;
        if (availableCount < requiredCount) {
            showMessage(`Missing ${requiredCount - availableCount} ${resourceType} for ${actionType}.`, 'error');
            return false; // Not enough cards
        }
    }

    if (recordUndo) savePlayerStateToHistory();

    // If all checks pass, deduct the cards
    for (const resourceType in requiredCards) {
        const countToDeduct = requiredCards[resourceType];
        for (let i = 0; i < countToDeduct; i++) {
            const index = playerHand.indexOf(resourceType);
            if (index > -1) {
                playerHand.splice(index, 1); // Remove one instance of the card
            }
        }
    }
    if (hasMedicineDiscount) {
        if (player?.citiesAndKnights) player.citiesAndKnights.medicineActive = false;
        allPlayersData._medicineActivePlayerId = null;
    }
    console.log(`Deducted cards for ${actionType}. New hand:`, playerHand);
    return true; // Cards deducted successfully
}

function renderTransferDropButtons() {
	  const slots = document.querySelectorAll('#transferDropButtons [data-transfer-slot]');
    if (!slots.length) return;

    const otherPlayerIds = ['player1', 'player2', 'player3', 'player4'].filter(pId => pId !== PLAYER_ID && isActiveCatanPlayer(pId));
    slots.forEach((button, index) => {
        const pId = otherPlayerIds[index];
        const name = pId ? String(allPlayersData[pId].playerName || pId) : '';
        const inactive = !pId;
        button.hidden = inactive;
        button.dataset.targetPlayer = pId || '';
        button.textContent = name || '\u00a0';
        button.disabled = inactive;
        button.title = inactive ? 'Inactive seat' : `Give selected cards to ${name}, or steal from ${name} when none are selected`;
    });
    updateHandSelectionButtons();
    }

function updateHandSelectionButtons() {
    const count = selectedHandCards.length;
    const handCount = allPlayersData[PLAYER_ID]?.hand?.length || 0;
    document.querySelectorAll('[data-hand-action]').forEach(button => {
        button.disabled = count === 0;
        button.title = button.dataset.handAction === 'drop'
            ? (count ? `Drop ${count}/${handCount} selected card${count === 1 ? '' : 's'}` : 'Select hand cards to drop')
            : 'Cancel hand selection';
    });
    const dropButton = document.querySelector('[data-hand-action="drop"]');
    if (dropButton) dropButton.textContent = count ? `Drop ${count}` : 'Drop';
}
function fitGameMap() {
    const map = isGamePage && document.querySelector('.game-map');
    if (!map || map.offsetParent === null) return;
    const available = window.innerHeight - (map.getBoundingClientRect().top + window.scrollY) - 12;
    map.style.maxWidth = `${Math.max(240, available * 1.2)}px`;
}
function resizeCanvas() {
    fitGameMap();
    if (isGamePage && canvas.parentElement.clientWidth === 0) return;

    const PLAYER_MAP_ZOOM = 1.6;
    const playerZoomed = isPlayerPage && mapZoomLevel === 2;

    const containerWidth = isPlayerPage
        ? canvas.parentElement.offsetWidth - canvas.parentElement.clientLeft * 2
        : canvas.parentElement.clientWidth;
    const containerHeight = canvas.parentElement.clientHeight;
    const aspectRatio = 1.2;
    if (isPlayerPage) {
        canvas.parentElement.style.height = `${containerWidth / aspectRatio}px`;
    }
    const zoomFactor = playerZoomed ? PLAYER_MAP_ZOOM : 1;
    let newWidth = containerWidth * zoomFactor;
    let newHeight = newWidth / aspectRatio;
    canvas.width = newWidth;
    canvas.height = newHeight;
    canvas.style.width = `${newWidth}px`;
    canvas.style.height = `${newHeight}px`;

    let minRawX = Infinity, maxRawX = -Infinity, minRawY = Infinity, maxRawY = -Infinity;
    if (boardTiles.length > 0) {
        boardTiles.forEach(tile => {
            const rawPixel = hexToRawPixel(tile.q, tile.r);
            const vertices = getHexVertices(rawPixel.x, rawPixel.y, TILE_RADIUS);
            vertices.forEach(v => {
                minRawX = Math.min(minRawX, v.x);
                maxRawX = Math.max(maxRawX, v.x);
                minRawY = Math.min(minRawY, v.y);
                maxRawY = Math.max(maxRawY, v.y);
            });
        });

        const boardActualWidth = maxRawX - minRawX;
        const boardActualHeight = maxRawY - minRawY;
        const portExtent = HEX_SIZE * 0.4 + PORT_SIZE;
        minRawX -= portExtent;
        maxRawX += portExtent;
        minRawY -= portExtent;
        maxRawY += portExtent;
        const boardWithPortsWidth = maxRawX - minRawX;
        const boardWithPortsHeight = maxRawY - minRawY;
        const baseBoardPadding = isPlayerPage && window.matchMedia('(max-width: 768px)').matches ? 12 : 48;
        const boardPadding = baseBoardPadding * zoomFactor;

        boardScale = Math.min(
            playerZoomed ? Infinity : 1,
            (canvas.width - boardPadding) / boardWithPortsWidth,
            (canvas.height - boardPadding) / boardWithPortsHeight
        );

        offsetX = (canvas.width / boardScale / 2) - (minRawX + boardWithPortsWidth / 2);
        offsetY = (canvas.height / boardScale / 2) - (minRawY + boardWithPortsHeight / 2);

        boardCenterRawX = minRawX + boardWithPortsWidth / 2;
        boardCenterRawY = minRawY + boardWithPortsHeight / 2;
    } else {
        offsetX = canvas.width / 2;
        offsetY = canvas.height / 2;
        boardCenterRawX = 0;
        boardCenterRawY = 0;
    }

    drawBoard();
}

function updatePlayerUI() {
    calculatepointsandcards();
    if (!isPlayerPage || !allPlayersData[PLAYER_ID]) return;
    updateCanvasCityKnightStatus();
    const playerNameDisplay = document.getElementById('playerNameDisplay');
    if (window.PLAYER_NAME && isActiveCatanPlayer(PLAYER_ID)) {
        allPlayersData[PLAYER_ID].playerName = shortPlayerName(window.PLAYER_NAME);
    }
    if (playerNameDisplay) playerNameDisplay.textContent = allPlayersData[PLAYER_ID].playerName;

    const scoreDisplay = document.getElementById('playerScoreDisplay');
    if (scoreDisplay) scoreDisplay.textContent = String(Number(allPlayersData[PLAYER_ID].score) || 0);

    const handCardsDiv = document.getElementById('handCards');
    if (handCardsDiv) {

        const resourceTypes = ['wood', 'sheep', 'rock', 'brick', 'hay', 'cloth', 'coin' , 'paper'];
        const resourceCounts = allPlayersData[PLAYER_ID].hand.reduce((counts, resourceType) => {
            counts[resourceType] = (counts[resourceType] || 0) + 1;
            return counts;
        }, {});
        resourceTypes.forEach(resourceType => {
            const count = resourceCounts[resourceType] || 0;
            const selectedCount = selectedHandCards.filter(resource => resource === resourceType).length;
            const remainingCount = Math.max(0, count - selectedCount);

            let cardItem = handCardsDiv.querySelector(`[data-resource-type="${resourceType}"]`);
            if (!cardItem) {
                cardItem = document.createElement('div');
                cardItem.classList.add('card-item', 'resource-card');
                cardItem.dataset.resourceType = resourceType;
                cardItem.addEventListener('click', () => toggleCardSelection(cardItem, resourceType));

                const countBadge = document.createElement('span');
                countBadge.classList.add('hand-card-count');
                cardItem.appendChild(countBadge);
                handCardsDiv.appendChild(cardItem);
            }

            cardItem.dataset.count = count;
            cardItem.querySelector('.hand-card-count').textContent = remainingCount;
            cardItem.setAttribute('aria-label', `${count} ${resourceType} cards`);
            cardItem.classList.toggle('selected', selectedCount > 0);

            // Placeholder styling: dimmed when 0, full opacity when owned
            cardItem.classList.toggle('hand-resource-empty', remainingCount === 0);
            cardItem.style.pointerEvents = count > 0 ? 'auto' : 'none';
        });

        document.getElementById('handCardCount').textContent = allPlayersData[PLAYER_ID].hand.length;
        console.log(`Client: updatePlayerUI - Hand cards rendered. Current hand: ${JSON.stringify(allPlayersData[PLAYER_ID].hand)}`);
    }

        renderTransferDropButtons();
        updateUndoButton();
        updateRollButton();
        updateRobberToolAvailability();
        updateCitiesAndKnightsTracker();
        updateSetupControls();
        renderPlayerStatsModal();
}

window.openPlayerStatsModal = function(event) {
    if (event) event.stopPropagation();
    console.log('[DEBUG] openPlayerStatsModal clicked');
    renderPlayerStatsModal();
    const modal = document.getElementById('playerStatsModal');
    if (modal) {
        modal.classList.remove('hidden');
    }
};

window.closePlayerStatsModal = function() {
    const modal = document.getElementById('playerStatsModal');
    if (modal) {
        modal.classList.add('hidden');
    }
};

function renderPlayerStatsModal() {
    if (!isPlayerPage) return;
    const modal = document.getElementById('playerStatsModal');
    if (!modal) return;

    const seatPlayerIds = ['player1', 'player2', 'player3', 'player4'];
    const registeredOrder = Array.isArray(allPlayersData._turnOrder)
        ? allPlayersData._turnOrder.filter(id => seatPlayerIds.includes(id))
        : [];
    const playerIds = [...new Set([...registeredOrder, ...seatPlayerIds])];

    playerIds.forEach((playerId, index) => {
        const player = allPlayersData[playerId];
        const active = isActiveCatanPlayer(playerId);

        const nameTh = modal.querySelector(`[data-pstats-col="${index}"]`);
        const scrTd = modal.querySelector(`[data-pstats-cell="${index}-scr"]`);
        const cdsTd = modal.querySelector(`[data-pstats-cell="${index}-cds"]`);
        const kntTd = modal.querySelector(`[data-pstats-cell="${index}-knt"]`);
        const vpTd = modal.querySelector(`[data-pstats-cell="${index}-vp"]`);
        const lvlTd = modal.querySelector(`[data-pstats-cell="${index}-lvl"]`);
        const mtTd = modal.querySelector(`[data-pstats-cell="${index}-mt"]`);
        const cells = [nameTh, scrTd, cdsTd, kntTd, vpTd, lvlTd, mtTd].filter(Boolean);

        if (!active || !player) {
            cells.forEach(cell => {
                cell.hidden = true;
                cell.textContent = '';
            });
            return;
        }

        cells.forEach(cell => { cell.hidden = false; });

        // 1. Player Name (with Longest Road icon if held)
        if (nameTh) {
            const rawName = String(player.playerName || playerId).trim();
            nameTh.textContent = rawName.charAt(0).toUpperCase() + rawName.slice(1);
            const pColor = window.CATAN_PLAYER_COLORS?.[playerId] || PLAYER_COLORS[playerId];
            if (pColor) {
                nameTh.style.color = pColor;
                nameTh.style.textShadow = '-1px -1px 0 #fff, 1px -1px 0 #fff, -1px 1px 0 #fff, 1px 1px 0 #fff';
            }
            if (player.longestroad) {
                const roadIcon = document.createElement('i');
                roadIcon.className = 'fas fa-road';
                roadIcon.style.marginLeft = '3px';
                nameTh.appendChild(roadIcon);
            }
        }

        // 2. Scr (Score)
        if (scrTd) scrTd.textContent = Number(player.score) || 0;

        // 3. Cds (Hand Cards - Progress Cards, e.g. 5-3)
        if (cdsTd) {
            const handCount = (player.hand || []).length;
            const progCount = (player.citiesAndKnights?.progressCards || []).length;
            cdsTd.textContent = `${handCount}-${progCount}`;
        }

        // 4. Knt (Total Knight Strength (Active Strength), e.g. 4(4))
        if (kntTd) {
            const knights = (player.structures || []).filter(s => s.type === 'knight');
            const kStr = k => Math.max(1, Math.min(3, Number(k.knightLevel) || 1));
            const totalStr = knights.reduce((sum, k) => sum + kStr(k), 0);
            const activeStr = knights.reduce((sum, k) => sum + (k.active === true ? kStr(k) : 0), 0);
            kntTd.textContent = `${totalStr}(${activeStr})`;
        }

        // 5. VP (Victory Points)
        if (vpTd) vpTd.textContent = getPlayerVictoryPoints(player);

        // 6. LVL (Trade-Politics-Science levels, e.g. 331)
        if (lvlTd) {
            const imp = player.citiesAndKnights?.improvements || {};
            lvlTd.textContent = ['trade', 'politics', 'science']
                .map(t => Math.min(5, Math.max(0, Number(imp[t]) || 0)))
                .join('');
        }

        // 7. MT (Metropolis count, e.g. 1)
        if (mtTd) mtTd.textContent = getPlayerMetropolisCount(playerId);
    });

    // 8. Barbarian Position (BB -7 .. BB 0)
    const bbFooter = document.getElementById('playerStatsBarbarianFooter');
    const bbText = document.getElementById('playerStatsBarbarianText');
    if (bbFooter && bbText) {
        const pos = Math.max(0, Math.min(7, Number(allPlayersData.barbarianShipPosition) || 0));
        const relativePos = 7 - pos; // 0 -> -7, 5 -> -2, 7 -> 0
        bbText.textContent = relativePos === 0 ? ' 0 (Attack!)' : `${relativePos}`;
        bbFooter.classList.toggle('is-attack', relativePos === 0);
    }
}


function resolveProgressCardImageUrl(cardName) {
    const card = String(cardName || '').trim();
    if (!card) return '/static/images/catan/dev_card.webp';

    const exactKnownMatches = {
        merchant: 'merchant.webp',
        merchant_fleet: 'merchantfleet.webp',
        master_merchant: 'merchant.webp',
        trade_monopoly: 'trademonopoly.webp',
        resource_monopoly: 'resourcemonopoly.webp',
        bishop: 'bishop.webp',
        diplomat: 'diplomat.webp',
        intrigue: 'intrigue.webp',
        saboteur: 'sabotour.webp',
        spy: 'spy.webp',
        deserter: 'deserter.webp',
        victory_point: 'victory_point.webp',
        printer: 'printer.webp',
        constitution: 'constitution.webp',
        alchemist: 'alchemist.webp',
        crane: 'crane.webp',
        mining: 'mining.webp',
        irrigation: 'irrigation.webp',
        inventor: 'inventor.webp',
        engineer: 'engineer.webp',
        medicine: 'medicine.webp',
        smith: 'smith.webp',
        road_building: 'roadbuilding.webp',
        harbor: 'commercial_harbour.webp',
        warlord: 'warlord.webp',
        wedding: 'wedding.webp',
        progress: 'dev_card.webp'
    };

    const exactMatch = exactKnownMatches[card];
    if (exactMatch) return `/static/images/catan/${exactMatch}`;

    const fallback = `${card}.webp`;
    return `/static/images/catan/${fallback}`;
}

function updateCitiesAndKnightsTracker() {
    if (!isPlayerPage || !allPlayersData[PLAYER_ID]) return;
    updateEventDieBookHighlight();
    const player = allPlayersData[PLAYER_ID];
    player.citiesAndKnights = normalizeCitiesAndKnightsState(player.citiesAndKnights);
    const state = player.citiesAndKnights;

    ['trade', 'politics', 'science'].forEach(track => {
        const marker = document.querySelector(`[data-metropolis-marker="${track}"]`);
        if (marker) {
            const ownerId = allPlayersData.metropolisOwners?.[track];
            marker.classList.toggle('is-owned', ownerId === PLAYER_ID);
            marker.setAttribute('aria-label', `${track} metropolis ${ownerId === PLAYER_ID ? 'owned by you' : ownerId ? `owned by ${allPlayersData[ownerId]?.playerName || ownerId}` : 'unowned'}`);
            marker.title = marker.getAttribute('aria-label');
        }
        const improvementOutput = document.querySelector(`[data-c2-value="improvements:${track}"]`);
        if (improvementOutput) improvementOutput.textContent = Math.min(5, state.improvements[track]);
        const deckCount = document.querySelector(`[data-progress-deck-count="${track}"]`);
        if (deckCount) deckCount.textContent = state.progressCards.length;

        const bookButton = document.querySelector(`[data-progress-book="${track}"]`);
        if (bookButton) {
            const level = state.improvements[track];
            const bookLevel = Math.min(5, level);
            const image = bookButton.querySelector('[data-progress-book-image]');
            const placeholder = bookButton.querySelector('[data-progress-book-placeholder]');

            bookButton.title = level >= 5
                ? `${track} progress at maximum level`
                : `Upgrade ${track} progress`;

            if (image.dataset.level !== String(bookLevel)) {
                image.dataset.level = String(bookLevel);
                image.hidden = true;
                placeholder.hidden = false;
                image.onload = () => {
                    if (image.dataset.level !== String(bookLevel)) return;
                    image.hidden = false;
                    placeholder.hidden = true;
                };
                image.onerror = () => {
                    if (image.dataset.level === String(bookLevel)) {
                        image.hidden = true;
                        placeholder.hidden = false;
                    }
                };
                image.src = `/static/images/catan/progressbook/${track}${bookLevel || ''}.webp`;
            }
        }
    });
    ['basic', 'strong', 'mighty'].forEach(strength => {
        const output = document.querySelector(`[data-c2-value="knights:${strength}"]`);
        if (output) output.textContent = state.knights[strength];
    });
    const wallsOutput = document.querySelector('[data-c2-value="cityWalls"]');
    if (wallsOutput) wallsOutput.textContent = state.cityWalls;
    const metropolisSelect = document.querySelector('[data-c2-metropolis]');
    if (metropolisSelect) metropolisSelect.value = state.metropolis;

    const progressCardsContainer = document.getElementById('progressCards');
    if (progressCardsContainer) {
        progressCardsContainer.replaceChildren();
        state.progressCards.forEach((progressCard, index) => {
            const card = document.createElement('button');
            card.type = 'button';
            card.className = 'c2-progress-card dev-card';
            card.dataset.resourceType = 'development';
            const cardName = progressCard === 'progress' ? 'progress' : progressCard;
            const imageUrl = resolveProgressCardImageUrl(cardName);
            card.style.backgroundImage = `url('${imageUrl}')`;
            card.style.backgroundSize = 'cover';
            card.style.backgroundRepeat = 'no-repeat';
            card.style.backgroundPosition = 'center';
            card.setAttribute('aria-label', `Progress card: ${progressCard === 'progress' ? `Progress Card ${index + 1}` : progressCard.replaceAll('_', ' ')}`);
            card.title = progressCard === 'progress'
                ? `Progress Card ${index + 1}`
                : progressCard.replaceAll('_', ' ');
            card.addEventListener('click', () => activateProgressCard(index));
            progressCardsContainer.appendChild(card);
        });
        for (let slot = state.progressCards.length; slot < 4; slot++) {
            const placeholder = document.createElement('div');
            placeholder.className = 'c2-progress-card c2-progress-card-empty';
            placeholder.setAttribute('aria-hidden', 'true');
            progressCardsContainer.appendChild(placeholder);
        }
    }
    const progressCardCount = document.getElementById('progressCardCount');
    if (progressCardCount) progressCardCount.textContent = String(state.progressCards.length);
    const lastRoll = allPlayersData.lastDiceRoll;
    const eventDie = lastRoll?.event_die;
    const gameActive = allPlayersData._gameStarted !== false &&
                       allPlayersData._turnPhase !== 'setup' &&
                       allPlayersData._turnRolled === true; 


    const eventToTrack = {
        'yellow_city': 'trade',
        'blue_city': 'politics',
        'green_city': 'science'
    };
    const activeTrack = eventToTrack[eventDie];
    const knightsWonAndNoVPAwarded = eventDie === 'black_ship' && allPlayersData._knightsWon === true;

    // Check if this player has already drawn for this roll
    const drawnList = Array.isArray(allPlayersData._drawnProgressCardPlayers) ? allPlayersData._drawnProgressCardPlayers : [];
    const alreadyDrawn = drawnList.includes(PLAYER_ID);

    if (gameActive && (activeTrack || knightsWonAndNoVPAwarded)) {
        progressCardButton.style.display = 'block';
        progressCardButton.disabled = alreadyDrawn;
        progressCardButton.style.opacity = alreadyDrawn ? '0.45' : '1';
        progressCardButton.style.cursor = alreadyDrawn ? 'not-allowed' : 'pointer';

        if (activeTrack) {
            progressCardButton.style.backgroundImage = `url('/static/images/catan/progressbook/${activeTrack}_b.webp')`;
            progressCardButton.title = alreadyDrawn
                ? `Already drawn a ${activeTrack} progress card this turn`
                : `Draw free ${activeTrack} progress card`;
        } else {
            progressCardButton.style.backgroundImage = "url('/static/images/catan/dev_card.webp')";
            progressCardButton.title = alreadyDrawn
                ? 'Already drawn your progress card this turn'
                : 'Catan defended: Choose any progress card!';
        }
    } else {
        progressCardButton.style.display = 'none';
        progressCardButton.style.backgroundImage = 'none';
    }
}

async function activateProgressCard(cardIndex) {
    if (allPlayersData._turnPhase === 'setup') return;

    const player = allPlayersData[PLAYER_ID];
    const progressCards = player?.citiesAndKnights?.progressCards;
    const cardName = progressCards?.[cardIndex];
    if (!cardName) return;

    const config = getProgressCardActionConfig(cardName);
    const result = await showProgressCardActionModal(config, cardName);

    // 1️⃣ CANCEL: Just close modal and do nothing
    if (!result || result.action === 'cancel') {
        return;
    }

    // 2️⃣ DROP: Immediately drop the card from hand via atomic SQLite transaction
    if (result.action === 'drop') {
        if (cardName === 'deserter') {
            pendingDeserterLevel = null;
            pendingDeserterActive = false;
            if (selectedPlayerTool === 'deserter') selectedPlayerTool = null;
        }
        try {
            const response = await fetch('/catan2/hand_transaction', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'drop_progress_card',
                    player_id: PLAYER_ID,
                    target_id: cardIndex,
                    cards: [cardName]
                })
            });
            const dropResult = await response.json();
            if (!response.ok || dropResult.status !== 'success') {
                throw new Error(dropResult.message || 'Could not drop progress card.');
            }
            await loadAllPlayerStatesFromBackend();
            updatePlayerUI();
            showMessage(`Dropped ${formatCardName(cardName)}.`);
        } catch (err) {
            showMessage(err.message || 'Error dropping progress card.', 'error');
        }
        return;
    }


    // 3️⃣ PLAY: Card action is executed
    // Special case for Victory Point cards (Printer, Constitution, victory_point)
    if (['printer', 'constitution', 'victory_point'].includes(cardName)) {
        savePlayerStateToHistory();
        progressCards.splice(cardIndex, 1);

        // Award +1 Victory Point
        player.victory_point = (Number(player.victory_point) || 0) + 1;

        const log = Array.isArray(allPlayersData.vpAwardLog) ? allPlayersData.vpAwardLog : [];
        log.push({
            type: 'progress_vp',
            card: formatCardName(cardName),
            playerName: player.playerName
        });
        allPlayersData.vpAwardLog = log;

        updatePlayerUI();
        await saveAllPlayerStatesToBackend(true);

        socket.emit('catan2_game_action_log', {
            pid: PLAYER_ID,
            message: `revealed ${formatCardName(cardName)} for +1 Victory Point!`,
            action: 'played',
            card: cardName
        });
        showMessage(`+1 Victory Point added to your score!`);
        return;
    }

    // Standard card actions
    if (['merchant', 'deserter', 'inventor'].includes(cardName) && (selectedRoadToMove || selectedKnightToMove)) {
        showMessage('Finish moving your road or knight first.', 'error');
        return;
    }

    if (cardName === 'merchant') {
        selectProgressCardBoardTool('merchant', 'Click a hex to place the Merchant.');
        return;
    }

    const handler = PROGRESS_CARD_ACTION_HANDLERS[cardName];
    if (handler) {
        await handler({ cardName, choice: result.choice });
        return;
    }

    await playSimpleProgressCard(cardName, 'Resolve its effect manually.');
}


function updateResourceSelectionTray(mode = 'take') {
    const tray = document.getElementById('resourceSelectionTray');
    const total = document.getElementById('resourceSelectionTotal');
    const details = document.getElementById('resourceSelectionDetails');
    const confirmButton = document.getElementById('confirmResourceSelection');
    const selectedResources = mode === 'drop' ? selectedHandCards : pendingResourceCards;
    const counts = selectedResources.reduce((result, resourceType) => {
        result[resourceType] = (result[resourceType] || 0) + 1;
        return result;
    }, {});

    tray.dataset.mode = mode;
    // Hand (drop) selections use the Drop/Clear buttons beside the transfer buttons instead of the tray.
    tray.hidden = mode === 'drop' || selectedResources.length === 0;
    updateHandSelectionButtons();
    total.textContent = mode === 'drop'
        ? `${selectedResources.length}/${allPlayersData[PLAYER_ID].hand.length} card${selectedResources.length === 1 ? '' : 's'} staged to drop`
        : `${selectedResources.length} card${selectedResources.length === 1 ? '' : 's'} selected`;
    details.textContent = Object.entries(counts)
        .sort(([first], [second]) => ['wood', 'paper', 'sheep', 'cloth', 'rock', 'coin', 'brick', 'hay'].indexOf(first) - ['wood', 'paper', 'sheep', 'cloth', 'rock', 'coin', 'brick', 'hay'].indexOf(second))
        .map(([resourceType, count]) => `${count}${({ wood: 'W', brick: 'B', rock: 'R', sheep: 'S', hay: 'H', coin: 'C', paper: 'P', cloth: 'L' })[resourceType] || resourceType[0].toUpperCase()}`)
        .join(' ');
    confirmButton.textContent = mode === 'drop' ? 'Drop cards' : 'Take cards';
    confirmButton.classList.toggle('resource-tray-drop', mode === 'drop');
    confirmButton.disabled = selectedResources.length === 0;
    document.querySelectorAll('.player-controls .resource-card').forEach(card => {
        const count = mode === 'take' ? counts[card.dataset.resourceType] || 0 : 0;
        card.classList.toggle('pending-pick', count > 0);
        card.setAttribute('aria-pressed', count > 0 ? 'true' : 'false');
        let badge = card.querySelector('.resource-pick-count');
        if (!badge) {
            badge = document.createElement('span');
            badge.className = 'resource-pick-count';
            card.appendChild(badge);
        }
        badge.textContent = count;
        badge.hidden = count === 0;
    });
}

function clearResourceSelection(forcedMode) {
    const tray = document.getElementById('resourceSelectionTray');
    const mode = typeof forcedMode === 'string' ? forcedMode : tray.dataset.mode || 'take';
    if (mode === 'drop') {
        selectedHandCards = [];
        document.getElementById('selectedCardCount').textContent = '0';
        document.querySelectorAll('#handCards .resource-card').forEach(card => {
            const count = Number(card.dataset.count || 0);
            card.classList.remove('selected');
            card.classList.toggle('hand-resource-empty', count === 0);
            card.querySelector('.hand-card-count').textContent = count;
            if (count === 0) card.setAttribute('aria-hidden', 'true');
            else card.removeAttribute('aria-hidden');
        });
    } else {
        pendingResourceCards = [];
    }
    updateResourceSelectionTray(mode);
}
let isCardOperationPending = false;
async function commitPendingResourceCards() {
    if (allPlayersData._turnPhase === 'setup') return;
    if (pendingResourceCards.length === 0 || isCardOperationPending) return;

    isCardOperationPending = true;
    const selectedResources = [...pendingResourceCards];
    const counts = selectedResources.reduce((result, resourceType) => {
        result[resourceType] = (result[resourceType] || 0) + 1;
        return result;
    }, {});

    try {
        // Fetch latest state from server first to ensure we have the most accurate hand
        await loadAllPlayerStatesFromBackend();

        savePlayerStateToHistory();
        allPlayersData[PLAYER_ID].hand.push(...selectedResources);
        pendingResourceCards = [];
        updateResourceSelectionTray('take');

        socket.emit('catan2_card_pick_log', {
            pid: PLAYER_ID,
            log: 'resource-pick',
            resources: counts,
            count: selectedResources.length
        });

        await saveAllPlayerStatesToBackend(true);
        updatePlayerUI();
        showMessage(`Added ${selectedResources.length} card(s) to your hand.`);
    } catch (err) {
        console.error('Card pick error:', err);
    } finally {
        isCardOperationPending = false;
    }
}



function toggleCardSelection(cardElement, resourceType) {
    if (pendingResourceCards.length > 0) {
        showMessage('Clear the staged resource picks before selecting hand cards.');
        return;
    }

    const cardCount = Number(cardElement.dataset.count || 0);
    const alreadySelected = selectedHandCards.filter(card => card === resourceType).length;
    if (alreadySelected >= cardCount) return;

    selectedHandCards.push(resourceType);
    const remainingCount = cardCount - alreadySelected - 1;
    cardElement.classList.add('selected');
    cardElement.classList.toggle('hand-resource-empty', remainingCount === 0);
    cardElement.querySelector('.hand-card-count').textContent = remainingCount;
    if (remainingCount === 0) cardElement.setAttribute('aria-hidden', 'true');
    const handCardsDiv = document.getElementById('handCards');
    if (!handCardsDiv) {
        console.warn("Element with ID 'handCards' not found.");
    }
    document.getElementById('selectedCardCount').textContent = selectedHandCards.length;
    updateResourceSelectionTray('drop');
    console.log('Selected cards:', selectedHandCards);
}

async function transferOrDropSelectedCards(currentPlayerId, targetPlayerId) {
    if (allPlayersData._turnPhase === 'setup' || isCardOperationPending) return;
    if (selectedHandCards.length === 0) {
        showMessage('No cards selected to transfer/drop.', 'error');
        return;
    }

    isCardOperationPending = true;
    try {
        // 1. Snapshot selections FIRST
        const transferredCards = [...selectedHandCards];
        selectedHandCards = [];
        document.getElementById('selectedCardCount').textContent = '0';
        updateResourceSelectionTray('drop');

        // 2. Refresh server state
        await loadAllPlayerStatesFromBackend();

        const cardCounts = transferredCards.reduce((counts, resourceType) => {
            counts[resourceType] = (counts[resourceType] || 0) + 1;
            return counts;
        }, {});

        savePlayerStateToHistory();

        // 3. Deduct from sender and add to recipient
        transferredCards.forEach(item => {
            const index = allPlayersData[currentPlayerId].hand.indexOf(item);
            if (index > -1) {
                allPlayersData[currentPlayerId].hand.splice(index, 1);
                if (targetPlayerId !== 'NA' && allPlayersData[targetPlayerId]) {
                    allPlayersData[targetPlayerId].hand.push(item);
                }
            }
        });

        socket.emit('catan2_game_action_log', {
            pid: currentPlayerId,
            message: targetPlayerId === 'NA' ? 'dropped cards' : `gave cards to ${allPlayersData[targetPlayerId]?.playerName}`,
            cards: cardCounts,
            action: targetPlayerId === 'NA' ? 'dropped' : 'gave',
            target: targetPlayerId === 'NA' ? null : targetPlayerId
        });

        await saveAllPlayerStatesToBackend(true);
        updatePlayerUI();
    } finally {
        isCardOperationPending = false;
    }
}



async function stealCards(currentPlayerId, targetPlayerId) {
    if (allPlayersData._turnPhase === 'setup') return;

    // Refresh state first so victim's hand is authoritative
    await loadAllPlayerStatesFromBackend();

    const targetHand = allPlayersData[targetPlayerId]?.hand || [];
    if (targetHand.length === 0) {
        showMessage('That player has no cards to steal.', 'error');
        return;
    }

    savePlayerStateToHistory();

    // Pick random card from victim
    const randomIndex = Math.floor(Math.random() * targetHand.length);
    const stolenCard = targetHand[randomIndex];

    allPlayersData[targetPlayerId].hand.splice(randomIndex, 1);
    allPlayersData[currentPlayerId].hand.push(stolenCard);

    // Save with forceSave=true so backend receives the transfer
    await saveAllPlayerStatesToBackend(true);
    updatePlayerUI();

    const victimName = allPlayersData[targetPlayerId]?.playerName || targetPlayerId;
    socket.emit('catan2_game_action_log', {
        pid: currentPlayerId,
        message: `stole from ${victimName}`,
        action: 'stole',
        target_name: victimName
    });

    showMessage(`You stole a card from ${victimName}.`);
}


/**
 * Rolls two dice 
 */
function getRandomInt(min, max) {
    min = Math.ceil(min);
    max = Math.floor(max);
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

function getDicePipHTML(value) {
    const pipPositions = {
        1: [4],
        2: [0, 8],
        3: [0, 4, 8],
        4: [0, 2, 6, 8],
        5: [0, 2, 4, 6, 8],
        6: [0, 2, 3, 5, 6, 8]
    };
    const pips = (pipPositions[value] || []).map(position => {
        const row = Math.floor(position / 3) + 1;
        const column = position % 3 + 1;
        return `<span class="die-pip" style="grid-area: ${row} / ${column}"></span>`;
    }).join('');
    return pips;
}

const CITIES_AND_KNIGHTS_EVENT_DIE = [
    'green_city', 'yellow_city', 'blue_city',
    'black_ship', 'black_ship', 'black_ship'
];

function getRandomCitiesAndKnightsEventFace() {
    return CITIES_AND_KNIGHTS_EVENT_DIE[getRandomInt(0, CITIES_AND_KNIGHTS_EVENT_DIE.length - 1)];
}

function getDiceFaceHTML(value, color) {
    return `<div class="dice-face dice-${color}" role="img" aria-label="${color} die showing ${value}">${getDicePipHTML(value)}</div>`;
}

const CITIES_AND_KNIGHTS_EVENT_FACE_ASSETS = {
    green_city: { label: 'Green city', image: 'diceg.webp', color: '#37844a' },
    yellow_city: { label: 'Yellow city', image: 'dicey.webp', color: '#e2bc29' },
    blue_city: { label: 'Blue city', image: 'diceb.webp', color: '#3275bc' },
    black_ship: { label: 'Black ship', image: 'dices.webp', color: '#151919' }
};

function getEventDieFaceHTML(eventFace) {
    const face = CITIES_AND_KNIGHTS_EVENT_FACE_ASSETS[eventFace] || CITIES_AND_KNIGHTS_EVENT_FACE_ASSETS.black_ship;
    const faceType = CITIES_AND_KNIGHTS_EVENT_FACE_ASSETS[eventFace] ? eventFace : 'black_ship';
    return `<div class="catan2-event-die-face event-${faceType}" role="img" aria-label="${face.label}"><img src="/static/images/catan/${face.image}" alt=""></div>`;
}

function setDiceFaceValue(face, value) {
    face.setAttribute('aria-label', `Die showing ${value}`);
    face.innerHTML = getDicePipHTML(value);
}

function setEventDieFace(element, eventFace) {
    const face = CITIES_AND_KNIGHTS_EVENT_FACE_ASSETS[eventFace] || CITIES_AND_KNIGHTS_EVENT_FACE_ASSETS.black_ship;
    const faceType = CITIES_AND_KNIGHTS_EVENT_FACE_ASSETS[eventFace] ? eventFace : 'black_ship';
    element.className = `catan2-event-die-face event-${faceType}`;
    element.setAttribute('aria-label', face.label);
    element.style.backgroundColor = face.color;
    let image = element.querySelector('img');
    if (!image) {
        image = document.createElement('img');
        image.alt = '';
        element.appendChild(image);
    }
    if (image.dataset.face !== faceType) {
        image.src = `/static/images/catan/${face.image}`;
        image.dataset.face = faceType;
    }
}

function renderGameDiceResult(dice, eventFace, playerName = '') {
    const displayElement = document.getElementById('diceroll');
    if (!displayElement) return;
    displayElement.innerHTML = `<div class="dice-result" aria-live="polite">${getDiceFaceHTML(dice[0], 'red')}${getDiceFaceHTML(dice[1], 'yellow')}${getEventDieFaceHTML(eventFace)}</div>`;
    const name = shortPlayerName(playerName || allPlayersData.lastDiceRoll?.player_name
        || allPlayersData[allPlayersData.lastDiceRoll?.player]?.playerName);
    if (isGamePage && name && !/^(player|playe$)/i.test(name)) {
        const label = document.createElement('strong');
        label.className = 'c2-dice-player';
        label.textContent = name;
        displayElement.querySelector('.dice-result').prepend(label);
    }
    displayElement.classList.remove('rolling');
    displayElement.classList.add('final-roll');
}

function renderLastGameDiceRoll() {
    const lastRoll = allPlayersData.lastDiceRoll;
    if (Array.isArray(lastRoll?.dice) && lastRoll.dice.length === 2
        && lastRoll.dice.every(value => Number.isInteger(value) && value >= 1 && value <= 6)
        && CITIES_AND_KNIGHTS_EVENT_DIE.includes(lastRoll.event_die)) {
        renderGameDiceResult(lastRoll.dice, lastRoll.event_die, lastRoll.player_name || allPlayersData[lastRoll.player]?.playerName);
    } else {
        const displayElement = document.getElementById('diceroll');
        if (displayElement) displayElement.replaceChildren();
    }
}

function getDiceRollOverlay() {
    let overlay = document.getElementById('diceRollOverlay');
    if (overlay) return overlay;

    overlay = document.createElement('div');
    overlay.id = 'diceRollOverlay';
    overlay.className = 'dice-roll-overlay';
    overlay.hidden = true;
    overlay.setAttribute('role', 'status');
    overlay.setAttribute('aria-live', 'polite');
    overlay.setAttribute('tabindex', '0');
    overlay.innerHTML = '<div class="dice-roll-panel"><div class="dice-overlay-dice"><div class="dice-face dice-red" role="img" aria-label="Red die"></div><div class="dice-face dice-yellow" role="img" aria-label="Yellow die"></div><div class="catan2-event-die-face event-black_ship" role="img" aria-label="Event die"></div></div></div>';
    overlay.addEventListener('click', dismissDiceRollOverlay);
    overlay.addEventListener('keydown', event => {
        if (event.key === 'Escape' && overlay.classList.contains('is-result')) {
            dismissDiceRollOverlay();
        }
    });
    document.body.appendChild(overlay);
    return overlay;
}

function dismissDiceRollOverlay() {
    const overlay = document.getElementById('diceRollOverlay');
    if (!overlay || !overlay.classList.contains('is-result')) return;
    if (diceOverlayHideTimeout) window.clearTimeout(diceOverlayHideTimeout);
    diceOverlayHideTimeout = null;
    overlay.classList.remove('is-visible', 'is-result');
    overlay.hidden = true;
    diceResultDismissedForRoll = true;
    syncCatan2RobberReminders();
}

function showSharedDiceRoll(finalDice, finalEventFace, fixedNumberDice = false) {
    diceRollInProgress = true;
    diceHighlightVisible = false;
    diceResultDismissedForRoll = false;
    if (diceAnimationInterval) window.clearInterval(diceAnimationInterval);
    if (diceAnimationTimeout) window.clearTimeout(diceAnimationTimeout);
    if (diceOverlayHideTimeout) window.clearTimeout(diceOverlayHideTimeout);

    const overlay = getDiceRollOverlay();
    const faces = overlay.querySelectorAll('.dice-face');
    const eventDie = overlay.querySelector('.catan2-event-die-face');
    overlay.hidden = false;
    overlay.classList.remove('is-result');
    overlay.classList.add('is-visible', 'is-rolling');

    let previousEventFace = null;
    const randomizeFaces = () => {
        faces.forEach((face, index) => setDiceFaceValue(face, fixedNumberDice ? finalDice[index] : getRandomInt(1, 6)));
        const eventFaces = Object.keys(CITIES_AND_KNIGHTS_EVENT_FACE_ASSETS).filter(face => face !== previousEventFace);
        previousEventFace = eventFaces[getRandomInt(0, eventFaces.length - 1)];
        setEventDieFace(eventDie, previousEventFace);
    };
    randomizeFaces();
    diceAnimationInterval = window.setInterval(randomizeFaces, 115);

    diceAnimationTimeout = window.setTimeout(() => {
        window.clearInterval(diceAnimationInterval);
        diceAnimationInterval = null;
        faces.forEach((face, index) => setDiceFaceValue(face, finalDice[index]));
        setEventDieFace(eventDie, finalEventFace);
        overlay.classList.remove('is-rolling');
        overlay.classList.add('is-result');

        diceRollInProgress = false;
        diceHighlightVisible = true;
        renderGameDiceResult(finalDice, finalEventFace);
        drawBoard();

        diceOverlayHideTimeout = window.setTimeout(dismissDiceRollOverlay, 5000);
    }, 700);
}


function rolldice()
{
    if (!isPlayerPage || turnRequestPending || allPlayersData._currentTurnPlayerId !== PLAYER_ID || allPlayersData._turnRolled === true) {
        updateRollButton();
        return;
    }
    markTurnRequestPending();
    socket.emit('catan2_roll_dice', { player_id: PLAYER_ID });

}

let turnRequestTimeout = null;

function markTurnRequestPending() {
    turnRequestPending = true;
    window.clearTimeout(turnRequestTimeout);
    // Release the button if the server never answers (e.g. dropped connection).
    turnRequestTimeout = window.setTimeout(clearTurnRequestPending, 8000);
    updateRollButton();
}

function clearTurnRequestPending() {
    turnRequestPending = false;
    window.clearTimeout(turnRequestTimeout);
    turnRequestTimeout = null;
    updateRollButton();
}
socket.on('catan2_undo_history_reset', () => {
    allPlayersData._undoStack = [];
    if (allPlayersData._turnPhase !== 'setup') allPlayersData._setupUndoOpen = false;
    updateUndoButton();
});

socket.on('catan2_board_edit_state', data => {
    boardEditingAllowed = data?.editable === true;
    if (boardEditingAllowed && builderHistoryStack.length === 0) saveBuilderState();
    if (!boardEditingAllowed) builderHistoryStack = [];
    updateBoardEditingUI();
});

socket.on('catan2_roll_rejected', data => {
    if (data.current_player) allPlayersData._currentTurnPlayerId = data.current_player;
    allPlayersData._turnRolled = data.turn_rolled === true;
    clearTurnRequestPending();

});

socket.on('catan2_end_turn_rejected', data => {
    if (data.current_player) allPlayersData._currentTurnPlayerId = data.current_player;
    allPlayersData._turnRolled = data.turn_rolled === true;
    clearTurnRequestPending();
    showMessage(data.message || 'You cannot end the turn right now.', 'error');
});
socket.on('catan2_turn_ended_broadcast', data => {
    if (endTurnTimerInterval) {
        clearInterval(endTurnTimerInterval);
        endTurnTimerInterval = null;
    }
    endTurnRemainingSeconds = 0;
    allPlayersData._currentTurnPlayerId = data?.current_player || null;
    allPlayersData._turnRolled = data?.turn_rolled === true;
    allPlayersData._turnPhase = data?.phase || allPlayersData._turnPhase;
    allPlayersData._robberMoveAvailable = false;
    allPlayersData._robberMovePlayerId = null;
    allPlayersData._freeRoads = 0;
    allPlayersData._freeRoadsPlayerId = null;
    allPlayersData._undoStack = [];
    allPlayersData._pendingDiscards = {};
    allPlayersData.lastDiceRoll = null;
    // Clear active card states and discounts for the ending turn
    allPlayersData._craneActivePlayerId = null;
    allPlayersData._medicineActivePlayerId = null;
    allPlayersData._freeWalls = 0;
    allPlayersData._freeWallsPlayerId = null;
    allPlayersData._smithActivePlayerId = null;
    allPlayersData._smithPromotionsRemaining = 0;

    if (allPlayersData[PLAYER_ID]?.citiesAndKnights) {
        allPlayersData[PLAYER_ID].citiesAndKnights.smithPromotionsRemaining = 0;
        allPlayersData[PLAYER_ID].citiesAndKnights.craneActive = false;
        allPlayersData[PLAYER_ID].citiesAndKnights.medicineActive = false;
        allPlayersData[PLAYER_ID].citiesAndKnights.engineerActive = false;
    }

    (allPlayersData[PLAYER_ID]?.structures || []).forEach(s => {
        if (s.type === 'knight') delete s.smithPromoted;
    });

    updateUndoButton();
    clearTurnRequestPending();
    updateRobberToolAvailability();
    renderGameScoreboard();

    
    document.querySelectorAll('[data-progress-book]').forEach(btn => btn.classList.remove('c2-book-highlight'));
    updateCitiesAndKnightsTracker(); // Immediately hides progress card button on all screens!
});


socket.on('catan2_roll_dice_broadcast', (data) => {
    const dice = Array.isArray(data?.dice) && data.dice.length === 2
        && data.dice.every(value => Number.isInteger(value) && value >= 1 && value <= 6)
        ? data.dice
        : [getRandomInt(1, 6), getRandomInt(1, 6)];
    const eventFace = CITIES_AND_KNIGHTS_EVENT_DIE.includes(data?.event_die)
        ? data.event_die
        : getRandomCitiesAndKnightsEventFace();
    if (data.current_player) allPlayersData._currentTurnPlayerId = data.current_player;
    allPlayersData._knightsWon = data?.knights_won === true;
    lastRobberSelfPromptKey = null;
    diceHighlightVisible = false;
    diceResultDismissedForRoll = false;
    allPlayersData._turnRolled = true;
    allPlayersData._robberMoveAvailable = data?.robber_move_available === true;
    if (allPlayersData._turnPhase !== 'setup') {
        if (endTurnTimerInterval) clearInterval(endTurnTimerInterval);
        endTurnRemainingSeconds = 15;
        updateRollButton();
        endTurnTimerInterval = setInterval(() => {
            endTurnRemainingSeconds--;
            if (endTurnRemainingSeconds <= 0) {
                clearInterval(endTurnTimerInterval);
                endTurnTimerInterval = null;
                endTurnRemainingSeconds = 0;
            }
            updateRollButton();
        }, 1000);
    }
    allPlayersData._robberMovePlayerId = data?.robber_move_player || null;
    allPlayersData._pendingDiscards = data?.pending_discards || {};
    allPlayersData.lastDiceRoll = {
        dice, event_die: eventFace, player: data.current_player,
        player_name: shortPlayerName(data.player_name || allPlayersData[data.current_player]?.playerName)
    };
    clearTurnRequestPending();
        allPlayersData._drawnProgressCardPlayers = [];
    clearTurnRequestPending();
    updateRobberToolAvailability();
    renderGameScoreboard();
    showSharedDiceRoll(dice, eventFace, data?.alchemist === true);
    drawBoard();
    updateEventDieBookHighlight();
    updateCitiesAndKnightsTracker(); // Updates deck button on ALL screens in real time!
});

let progressCardPopupTimeout = null;
function hideProgressCardPopup() {
    const popup = document.getElementById('progressCardPopup');
    if (popup) {
        popup.style.display = 'none';
    }
    window.clearTimeout(progressCardPopupTimeout);
    progressCardPopupTimeout = null;
}

socket.on('catan2_progress_card_played_broadcast', data => {
    const popup = document.getElementById('progressCardPopup');
    if (!isGamePage || !popup || typeof data?.card !== 'string') return;
    if (!isActiveCatanPlayer(data.pid)) return;

    const card = data.card;
    const cardLabel = card.replaceAll('_', ' ').replace(/\b\w/g, character => character.toUpperCase());
    const playerName = allPlayersData[data.pid]?.playerName || data.pid;
    
    const playerText = data.target 
        ? `${playerName} > ${data.target}` 
        : `${playerName} played`;

    // 1. Set values in the centered overlay
    document.getElementById('progressCardPopupPlayer').textContent = playerText;
    document.getElementById('progressCardPopupName').textContent = cardLabel;
    
    // Resolve and set card description text
    const descText = window.CATAN2_PROGRESS_CARD_NOTES?.[card] || 'Resolve its effect manually.';
    document.getElementById('progressCardPopupDescription').textContent = descText;

    // Set card image
    const image = document.getElementById('progressCardPopupImage');
    if (image) {
        image.src = resolveProgressCardImageUrl(card);
        image.alt = cardLabel;
    }

    // 2. Display as a full flex-centered modal overlay
    popup.style.display = 'flex';

    // 3. Set a strict 10-second (10000ms) auto-hide timer!
    window.clearTimeout(progressCardPopupTimeout);
    progressCardPopupTimeout = window.setTimeout(hideProgressCardPopup, 10000);
});

if (isGamePage) {
    document.addEventListener('click', hideProgressCardPopup, true);
}


function updateLargestArmyHolder() {
    const playerIds = Object.keys(allPlayersData).filter(playerId => playerId.startsWith('player'));
    const knightCounts = playerIds.map(playerId => Number(allPlayersData[playerId].knightplayed) || 0);
    const highestCount = Math.max(0, ...knightCounts);
    const currentHolder = playerIds.find(playerId => allPlayersData[playerId].largestarmy);
    if (currentHolder) {
        if (allPlayersData[currentHolder].largestarmymanual) return;
        const holderCount = Number(allPlayersData[currentHolder].knightplayed) || 0;
        if (holderCount >= 3 && highestCount <= holderCount) return;
        if (holderCount < 3) {
            playerIds.forEach(playerId => {
                allPlayersData[playerId].largestarmy = 0;
                allPlayersData[playerId].largestarmymanual = 0;
            });
        }
    }
    if (highestCount < 3) return;

    const leaders = playerIds.filter(playerId => (Number(allPlayersData[playerId].knightplayed) || 0) === highestCount);
    if (leaders.length !== 1) return;

    playerIds.forEach(playerId => {
        allPlayersData[playerId].largestarmy = playerId === leaders[0] ? 1 : 0;
        allPlayersData[playerId].largestarmymanual = 0;
    });
}


function renderVpAwardLog() {
    const log = document.getElementById('vpAwardLog');
    if (!log) return;
    log.replaceChildren();
    const awards = Array.isArray(allPlayersData.vpAwardLog) ? allPlayersData.vpAwardLog : [];
    if (awards.length === 0) {
        const empty = document.createElement('li');
        empty.className = 'c2-vp-log-empty';
        empty.textContent = 'No awards yet.';
        log.appendChild(empty);
        return;
    }
    awards.slice().reverse().forEach(award => {
        if (/^(player|playe$)/i.test(String(award.playerName || '').trim())) return;
        const item = document.createElement('li');
        const description = document.createElement('span');
        description.textContent = award.type === 'metropolis'
            ? `${award.track} Metrop > `
            : award.type === 'title'
                ? `${award.title} > `
                : award.type === 'progress_vp'
                    ? ''
                    : 'Victory Point > ';
        const playerName = document.createElement('strong');
        playerName.className = 'c2-vp-log-player';
        playerName.textContent = award.playerName;
        description.appendChild(playerName);
        if (award.type === 'progress_vp') {
            description.appendChild(document.createTextNode(` > (VP) ${award.card}`));
        }
        item.appendChild(description);
        log.appendChild(item);
    });
}

function renderActivityLog() {
    const log = document.getElementById('activityLog');
    if (!log) return;
    log.replaceChildren();
    const entries = Array.isArray(allPlayersData.activityLog) ? allPlayersData.activityLog : [];
    if (entries.length === 0) {
        const empty = document.createElement('li');
        empty.textContent = 'No activity yet.';
        log.appendChild(empty);
        return;
    }
    const displayEntries = entries.slice().reverse();
    for (let index = 0; index < displayEntries.length - 1; index++) {
        const received = displayEntries[index];
        const played = displayEntries[index + 1];
        if (received.action === 'received' && played.action === 'played'
            && ['trade_monopoly', 'resource_monopoly'].includes(played.card) && received.pid === played.pid) {
            [displayEntries[index], displayEntries[index + 1]] = [played, received];
            index++;
        }
    }
    displayEntries.forEach(entry => {
        if (entry.pid ? !isActiveCatanPlayer(entry.pid) : /^(player|playe$)/i.test(String(entry.player || '').trim())) return;
        const item = document.createElement('li');
        const actor = document.createElement('strong');
        actor.className = 'c2-activity-player';
        actor.textContent = shortPlayerName(entry.player || allPlayersData[entry.pid]?.playerName || 'Player');
        const color = PLAYER_COLORS[entry.pid];
        if (color) actor.style.color = color;
        item.appendChild(actor);
        const action = entry.action;
        const label = document.createElement('span');
        label.textContent = ({ picked: 'took', dropped: 'dropped', gave: 'gave', stole: 'stole from', received: 'got',
            built: 'built', placed: 'placed', upgraded: 'upgraded', activated: 'activated', removed: 'removed',
            moved: 'moved', played: 'played', progress_draw: 'took', progress_drop: 'dropped', progress_replace: 'replaced' })[action] || entry.message || '';
        item.appendChild(label);
        const appendCard = (source, count, description, played = false) => {
            const card = document.createElement('span');
            card.className = 'c2-activity-card';
            card.title = description;
            if (played && source.endsWith('/dev_card.webp')) {
                card.classList.add('c2-activity-named-front');
                const symbol = document.createElement('i');
                symbol.className = `fas ${{ spy: 'fa-user-secret', warlord: 'fa-chess-knight', harbor: 'fa-anchor' }[entry.card] || 'fa-scroll'}`;
                symbol.setAttribute('aria-hidden', 'true');
                const name = document.createElement('strong');
                name.textContent = description;
                card.append(symbol, name);
            } else {
                const image = document.createElement('img');
                image.src = source;
                image.alt = description;
                card.appendChild(image);
            }
            if (count > 1) {
                const badge = document.createElement('span');
                badge.textContent = count;
                card.appendChild(badge);
            }
            item.appendChild(card);
        };
        Object.entries(entry.cards || {}).forEach(([resource, count]) => {
            if (['wood', 'brick', 'rock', 'sheep', 'hay', 'paper', 'cloth', 'coin'].includes(resource) && count > 0) {
                appendCard(`/static/images/catan/${resource}.webp`, count, `${count} ${resource}`);
            }
        });
        if (action === 'received') {
            if (!Object.keys(entry.cards || {}).length) label.textContent = 'got 0';
            const sources = (entry.sources || []).filter(name => !/^(player|playe$)/i.test(name));
            if (sources.length) {
                const from = document.createElement('span');
                from.textContent = 'from';
                item.appendChild(from);
                sources.forEach((name, index) => {
                    if (index) item.appendChild(document.createTextNode(', '));
                    const source = document.createElement('strong');
                    source.className = 'c2-activity-player';
                    source.textContent = shortPlayerName(name);
                    item.appendChild(source);
                });
            }
        }
        if (['progress_draw', 'progress_drop', 'progress_replace'].includes(action)
            || action === 'picked' && entry.kind === 'pick' && !Object.keys(entry.cards || {}).length) {
            const recordedDeck = entry.deck || String(entry.message || '').match(/\b(?:drew|took)\s+(politics|trade|science)\b/i)?.[1]?.toLowerCase();
            const deck = ['politics', 'trade', 'science'].includes(recordedDeck) ? recordedDeck : null;
            const cardBack = deck ? `/static/images/catan/progressbook/${deck}_b.webp` : '/static/images/catan/dev_card.webp';
            const cardDescription = deck ? `${formatCardName(deck)} progress card` : 'Progress card';
            appendCard(action === 'progress_replace' ? '/static/images/catan/dev_card.webp' : cardBack,
                1, action === 'progress_replace' ? 'Progress card' : cardDescription);
            if (action === 'progress_replace') {
                const arrow = document.createElement('i');
                arrow.className = 'fas fa-arrow-right';
                arrow.setAttribute('aria-hidden', 'true');
                item.appendChild(arrow);
                appendCard(cardBack, 1, cardDescription);
            }
        } else if (action === 'played' && entry.card) {
            appendCard(resolveProgressCardImageUrl(entry.card), 1, formatCardName(entry.card), true);
        } else if (entry.piece) {
            const icons = { house: 'fa-home', city: 'fa-city', road: 'fa-road', wall: 'fa-chess-rook', knight: 'fa-chess-knight', robber: 'fa-user-secret', merchant: 'fa-user-tie' };
            const icon = document.createElement('i');
            icon.className = `fas ${icons[entry.piece] || 'fa-hammer'} c2-activity-piece`;
            icon.setAttribute('role', 'img');
            icon.setAttribute('aria-label', entry.piece);
            icon.title = formatCardName(entry.piece);
            item.appendChild(icon);
        }
        if (entry.target_name && !/^(player|playe$)/i.test(entry.target_name)) {
            const arrow = document.createElement('i');
            arrow.className = 'fas fa-arrow-right';
            arrow.setAttribute('aria-hidden', 'true');
            const target = document.createElement('strong');
            target.className = 'c2-activity-player';
            target.textContent = shortPlayerName(entry.target_name);
            item.append(arrow, target);
        }
        item.dataset.kind = entry.kind || 'action';
        log.appendChild(item);
    });
}


// ✅ NEW: Victory points only count when the card is played
function getPlayerVictoryPoints(player) {
    return Number(player.victory_point) || 0;
}

function getPlayerMetropolisCount(playerId) {
    return ['trade', 'politics', 'science'].filter(track =>
        allPlayersData.metropolisOwners?.[track] === playerId
    ).length;
}
function renderGameScoreboard() {
    if (!isGamePage) return;

    const seatPlayerIds = ['player1', 'player2', 'player3', 'player4'];
    const registeredOrder = Array.isArray(allPlayersData._turnOrder)
        ? allPlayersData._turnOrder.filter(playerId => seatPlayerIds.includes(playerId))
        : [];
    const playerIds = [...new Set([...registeredOrder, ...seatPlayerIds])];
    const highestScore = Math.max(0, ...playerIds.filter(isActiveCatanPlayer).map(playerId => Number(allPlayersData[playerId]?.score) || 0));

    playerIds.forEach((playerId, index) => {
        const player = allPlayersData[playerId];
        const active = isActiveCatanPlayer(playerId);

        // Update modal choice buttons
        document.querySelectorAll(`[data-award-vp="${playerId}"], [data-metropolis-player="${playerId}"], [data-title-player="${playerId}"]`).forEach(button => {
            button.hidden = !active;
            button.disabled = !active;
            button.textContent = active ? player.playerName : '';
        });

        // Cells for this player's column across metric rows
        const nameCell = document.getElementById(`cell-${index}-name`);
        const scCell = document.getElementById(`cell-${index}-sc`);
        const knCell = document.getElementById(`cell-${index}-kn`);
        const vpCell = document.getElementById(`cell-${index}-vp`);
        const mtCell = document.getElementById(`cell-${index}-mt`);
        const lvlCell = document.getElementById(`cell-${index}-lvl`);
        const cardsCell = document.getElementById(`cell-${index}-cards`);
        const colCells = [nameCell, scCell, cardsCell, knCell, vpCell, mtCell, lvlCell].filter(Boolean);
        if (cardsCell) {
            const handCount = (player.hand || []).length;
            const progressCount = (player.citiesAndKnights?.progressCards || []).length;
            cardsCell.textContent = `${handCount}-${progressCount}`;
            cardsCell.title = `${handCount} resource/commodity cards, ${progressCount} progress cards`;
        }
        if (!active) {
            colCells.forEach(cell => {
                cell.hidden = true;
                cell.textContent = '';
                cell.classList.remove('c2-score-leader', 'c2-score-inactive', 'c2-score-active');
            });
            return;
        }

        const isLeader = highestScore > 0 && Number(player.score) === highestScore;
        const isInactiveName = /^playe/i.test(String(player.playerName || '').trim());
        const isActiveTurn = playerId === allPlayersData._currentTurnPlayerId;

        colCells.forEach(cell => {
            cell.hidden = false;
            cell.classList.toggle('c2-score-leader', isLeader);
            cell.classList.toggle('c2-score-inactive', isInactiveName);
            cell.classList.toggle('c2-score-active', isActiveTurn);
        });

        // 1. Name & Longest Road Icon
        if (nameCell) {
            nameCell.textContent = player.playerName;
            if (player.longestroad) {
                const roadIcon = document.createElement('i');
                roadIcon.className = 'fas fa-road';
                roadIcon.title = 'Longest road';
                roadIcon.setAttribute('role', 'img');
                roadIcon.setAttribute('aria-label', 'Longest road');
                nameCell.appendChild(document.createTextNode(' '));
                nameCell.appendChild(roadIcon);
            }
        }

        // 2. Score (SC)
        if (scCell) scCell.textContent = player.score;

        // 3. Knights (KN)
        if (knCell) {
            const knights = (player.structures || []).filter(structure => structure.type === 'knight');
            const knightStrength = knight => Math.max(1, Math.min(3, Number(knight.knightLevel) || 1));
            const totalStrength = knights.reduce((total, knight) => total + knightStrength(knight), 0);
            const activeStrength = knights.reduce((total, knight) => total + (knight.active === true ? knightStrength(knight) : 0), 0);
            knCell.textContent = `${totalStrength}(${activeStrength})`;
            knCell.title = `${totalStrength} knight strength (${activeStrength} active strength)`;
        }

        // 4. Victory Points (VP)
        if (vpCell) vpCell.textContent = getPlayerVictoryPoints(player);

        // 5. Metropolis (MT)
        if (mtCell) mtCell.textContent = getPlayerMetropolisCount(playerId);

        // 6. Progress Levels (LVL)
        if (lvlCell) {
            const improvements = player.citiesAndKnights?.improvements || {};
            lvlCell.textContent = ['trade', 'politics', 'science'].map(track =>
                Math.min(5, Math.max(0, Number(improvements[track]) || 0))
            ).join('');
        }

        // Update award action buttons
        const awardButton = document.querySelector(`[data-award-vp="${playerId}"]`);
        if (awardButton) awardButton.textContent = player.playerName;
        const metropolisButton = document.querySelector(`[data-metropolis-player="${playerId}"]`);
        if (metropolisButton) metropolisButton.textContent = player.playerName;
        const titleButton = document.querySelector(`[data-title-player="${playerId}"]`);
        if (titleButton) titleButton.textContent = player.playerName;
    });
}


function calculatepointsandcards() {
    for (const playerId in allPlayersData) {
        if (!playerId.startsWith('player')) continue;

        const player = allPlayersData[playerId];
        let score = player.longestroad ? 2 : 0;
        const structurePoints = new Map();
        for (const structure of player.structures || []) {
            const points = structure.type === 'city' ? 2 : structure.type === 'house' ? 1 : 0;
            if (points === 0) continue;
            const junctionId = structure.junction.id;
            structurePoints.set(junctionId, Math.max(structurePoints.get(junctionId) || 0, points));
        }
        score += [...structurePoints.values()].reduce((total, points) => total + points, 0);
        score += getPlayerVictoryPoints(player);
        score += getPlayerMetropolisCount(playerId) * 2;
        if (allPlayersData.merchant?.owner === playerId
            && allPlayersData.merchant.q !== 100 && allPlayersData.merchant.r !== 100) {
            score += 1;
        }
        player.score = score;
    }

    renderGameScoreboard();
    socket.emit('catan2_score_update');
}

const awardVpButton = document.getElementById('awardVpButton');
const awardVpModal = document.getElementById('awardVpModal');
const awardVpChoices = document.getElementById('awardVpChoices');
if (awardVpButton && awardVpModal) {
    const closeAwardVpModal = () => awardVpModal.classList.add('hidden');
    awardVpButton.addEventListener('click', () => awardVpModal.classList.remove('hidden'));
    document.getElementById('cancelAwardVp').addEventListener('click', closeAwardVpModal);
    awardVpModal.addEventListener('click', event => {
        if (event.target === awardVpModal) closeAwardVpModal();
    });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !awardVpModal.classList.contains('hidden')) closeAwardVpModal();
    });
    awardVpChoices.querySelectorAll('[data-award-vp]').forEach(button => {
        button.addEventListener('click', async () => {
            closeAwardVpModal();
            awardVpButton.disabled = true;
            try {
                const response = await fetch('/catan2/load_play_state');
                const result = await response.json();
                if (!response.ok || result.status !== 'success') throw new Error(result.message || 'Could not load game state');
                const player = result.play_state[button.dataset.awardVp];
                if (!player) throw new Error('Player not found');
                player.victory_point = (Number(player.victory_point) || 0) + 1;
                const awardLog = Array.isArray(result.play_state.vpAwardLog) ? result.play_state.vpAwardLog : [];
                awardLog.push({
                    playerId: button.dataset.awardVp,
                    playerName: player.playerName
                });
                result.play_state.vpAwardLog = awardLog;
                const saveResponse = await fetch('/catan2/save_play_state', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(result.play_state)
                });
                const saved = await saveResponse.json();
                if (!saveResponse.ok || saved.status !== 'success') throw new Error(saved.message || 'Could not save victory point');
                await loadAllStatesFromBackend();
            } catch (error) {
                showMessage(`Could not award VP: ${error.message}`, 'error');
            } finally {
                awardVpButton.disabled = false;
            }
        });
    });
}

const awardMetropolisButton = document.getElementById('awardMetropolisButton');
if (awardMetropolisButton) {
    const trackModal = document.getElementById('metropolisTrackModal');
    const playerModal = document.getElementById('metropolisPlayerModal');
    const playerButtons = playerModal.querySelectorAll('[data-metropolis-player]');
    const canOwnMetropolis = (player, track) =>
        Number(player?.citiesAndKnights?.improvements?.[track]) >= 4;
    let selectedTrack = null;
    const closeMetropolisModals = () => {
        trackModal.classList.add('hidden');
        playerModal.classList.add('hidden');
        selectedTrack = null;
    };
    awardMetropolisButton.addEventListener('click', () => trackModal.classList.remove('hidden'));
    document.getElementById('cancelMetropolisTrack').addEventListener('click', closeMetropolisModals);
    document.getElementById('cancelMetropolisPlayer').addEventListener('click', closeMetropolisModals);
    [trackModal, playerModal].forEach(modal => {
        modal.addEventListener('click', event => {
            if (event.target === modal) closeMetropolisModals();
        });
    });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') closeMetropolisModals();
    });
    trackModal.querySelectorAll('[data-metropolis-track]').forEach(button => {
        button.addEventListener('click', () => {
            selectedTrack = button.dataset.metropolisTrack;
            playerButtons.forEach(playerButton => {
                const player = allPlayersData[playerButton.dataset.metropolisPlayer];
                playerButton.disabled = !canOwnMetropolis(player, selectedTrack);
                playerButton.title = playerButton.disabled
                    ? `Requires ${button.textContent} progress level 4`
                    : '';
            });
            document.getElementById('metropolisPlayerTitle').textContent = `${button.textContent} Metropolis`;
            trackModal.classList.add('hidden');
            playerModal.classList.remove('hidden');
        });
    });
    playerButtons.forEach(button => {
        button.addEventListener('click', async () => {
            const track = selectedTrack;
            const playerId = button.dataset.metropolisPlayer;
            closeMetropolisModals();
            if (!track) return;
            awardMetropolisButton.disabled = true;
            try {
                const response = await fetch('/catan2/load_play_state');
                const result = await response.json();
                if (!response.ok || result.status !== 'success') throw new Error(result.message || 'Could not load game state');
                const state = result.play_state;
                const player = state[playerId];
                if (!player) throw new Error('Player not found');
                if (!canOwnMetropolis(player, track)) {
                    throw new Error(`${player.playerName} needs ${track} progress level 4`);
                }
                const owners = state.metropolisOwners || {};
                const previousOwnerId = owners[track];
                if (previousOwnerId === playerId) return;
                owners[track] = playerId;
                state.metropolisOwners = owners;
                const log = Array.isArray(state.vpAwardLog) ? state.vpAwardLog : [];
                log.push({
                    type: 'metropolis',
                    track: track[0].toUpperCase() + track.slice(1),
                    playerName: player.playerName,
                    previousOwnerName: previousOwnerId ? state[previousOwnerId]?.playerName : null
                });
                state.vpAwardLog = log;
                const saveResponse = await fetch('/catan2/save_play_state', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(state)
                });
                const saved = await saveResponse.json();
                if (!saveResponse.ok || saved.status !== 'success') throw new Error(saved.message || 'Could not save metropolis');
                await loadAllStatesFromBackend();
            } catch (error) {
                showMessage(`Could not award metropolis: ${error.message}`, 'error');
            } finally {
                awardMetropolisButton.disabled = false;
            }
        });
    });
}
const awardTitleButton = document.getElementById('awardTitleButton');
if (awardTitleButton) {
    const playerModal = document.getElementById('titlePlayerModal');
    const closeTitleModal = () => {
        playerModal.classList.add('hidden');
    };
    awardTitleButton.addEventListener('click', () => playerModal.classList.remove('hidden'));
    document.getElementById('cancelTitlePlayer').addEventListener('click', closeTitleModal);
    playerModal.addEventListener('click', event => {
        if (event.target === playerModal) closeTitleModal();
    });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') closeTitleModal();
    });
    playerModal.querySelectorAll('[data-title-player]').forEach(button => {
        button.addEventListener('click', async () => {
            const playerId = button.dataset.titlePlayer;
            closeTitleModal();
            awardTitleButton.disabled = true;
            try {
                const response = await fetch('/catan2/load_play_state');
                const result = await response.json();
                if (!response.ok || result.status !== 'success') throw new Error(result.message || 'Could not load game state');
                const state = result.play_state;
                const player = state[playerId];
                if (!player) throw new Error('Player not found');
                const playerIds = ['player1', 'player2', 'player3', 'player4'];
                const previousOwnerId = playerIds.find(id => state[id]?.longestroad);
                if (previousOwnerId === playerId) return;
                playerIds.forEach(id => {
                    state[id].longestroad = id === playerId ? 1 : 0;
                    state[id].longestroadmanual = id === playerId ? 1 : 0;
                });
                const log = Array.isArray(state.vpAwardLog) ? state.vpAwardLog : [];
                log.push({
                    type: 'title',
                    title: 'Longest Road',
                    playerName: player.playerName,
                    previousOwnerName: previousOwnerId ? state[previousOwnerId].playerName : null
                });
                state.vpAwardLog = log;
                const saveResponse = await fetch('/catan2/save_play_state', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(state)
                });
                const saved = await saveResponse.json();
                if (!saveResponse.ok || saved.status !== 'success') throw new Error(saved.message || 'Could not save Longest Road');
                await loadAllStatesFromBackend();
            } catch (error) {
                showMessage(`Could not award Longest Road: ${error.message}`, 'error');
            } finally {
                awardTitleButton.disabled = false;
            }
        });
    });
}
const openDistributeProgressModalBtn = document.getElementById('openDistributeProgressModalBtn');
const distributeProgressModal = document.getElementById('distributeProgressModal');
if (openDistributeProgressModalBtn && distributeProgressModal) {
    const closeDistributeModal = () => {
        distributeProgressModal.classList.add('hidden');
    };

    const syncDistributeModalPlayers = () => {
        ['player1', 'player2', 'player3', 'player4'].forEach(pid => {
            const row = distributeProgressModal.querySelector(`[data-distribute-player-row="${pid}"]`);
            const nameSpan = distributeProgressModal.querySelector(`[data-distribute-player-name="${pid}"]`);
            const checkbox = row?.querySelector('input[type="checkbox"]');
            const active = isActiveCatanPlayer(pid);
            if (row) row.hidden = !active;
            if (checkbox) {
                checkbox.checked = false;
                checkbox.disabled = !active;
            }
            if (nameSpan && active) {
                const p = allPlayersData[pid];
                const progCount = (p?.citiesAndKnights?.progressCards || []).length;
                nameSpan.textContent = `${p.playerName} (${progCount})`;
            }
        });
    };

    openDistributeProgressModalBtn.addEventListener('click', () => {
        syncDistributeModalPlayers();
        distributeProgressModal.classList.remove('hidden');
    });

    document.getElementById('cancelDistributeProgressBtn')?.addEventListener('click', closeDistributeModal);
    distributeProgressModal.addEventListener('click', event => {
        if (event.target === distributeProgressModal) closeDistributeModal();
    });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !distributeProgressModal.classList.contains('hidden')) {
            closeDistributeModal();
        }
    });

    document.getElementById('confirmDistributeProgressBtn')?.addEventListener('click', async () => {
        const selectedDeck = distributeProgressModal.querySelector('input[name="distribute_deck"]:checked')?.value;
        const selectedPlayers = [...distributeProgressModal.querySelectorAll('input[name="distribute_player"]:checked')]
            .map(input => input.value);

        if (!selectedDeck) {
            showMessage('Select a progress deck first.', 'error');
            return;
        }
        if (selectedPlayers.length === 0) {
            showMessage('Select at least one player.', 'error');
            return;
        }

        const confirmBtn = document.getElementById('confirmDistributeProgressBtn');
        confirmBtn.disabled = true;
        try {
            const response = await fetch('/catan2/progress_card/distribute', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    deck: selectedDeck,
                    player_ids: selectedPlayers
                })
            });
            const result = await response.json();
            if (!response.ok || result.status !== 'success') {
                throw new Error(result.message || 'Could not distribute progress cards.');
            }
            closeDistributeModal();
            await loadAllStatesFromBackend();
            showMessage(result.message || 'Progress card(s) distributed.');
        } catch (error) {
            showMessage(error.message, 'error');
        } finally {
            confirmBtn.disabled = false;
        }
    });
}

async function onCatanPlayerPageLoad() {
    await refreshCatanState();
    const registeredName = shortPlayerName(window.PLAYER_NAME);
    if (registeredName && allPlayersData[PLAYER_ID].playerName !== registeredName) {
        allPlayersData[PLAYER_ID].playerName = registeredName;
        await saveAllPlayerStatesToBackend();
    }
    updatePlayerUI();
}

let stateRefreshReady = false;
let stateRefreshPending = false;
let stateRefreshPromise = null;

function refreshCatanState() {
    stateRefreshPending = true;
    if (!stateRefreshReady) return Promise.resolve();
    if (stateRefreshPromise) return stateRefreshPromise;
    stateRefreshPromise = (async () => {
        try {
            while (stateRefreshPending) {
                stateRefreshPending = false;
                await loadAllStatesFromBackend();
                updatePlayerUI();
            }
        } finally {
            stateRefreshPromise = null;
        }
    })();
    return stateRefreshPromise;
}
/**
 * Updates the top-middle canvas indicator with combined totals for ALL players:
 * C = Combined cities across all players
 * K = Combined knight strength across all players (Combined active strength)
 * Text color is RED if Total Cities > Total Active Knights, otherwise GREEN.
 */
function updateCanvasCityKnightStatus() {
    if (!isPlayerPage) return;

    const badge = document.getElementById('canvasCityKnightStatus');
    const textEl = document.getElementById('canvasCityKnightText');
    if (!badge || !textEl) return;

    let totalCities = 0;
    let totalKnightStrength = 0;
    let totalActiveKnightStrength = 0;

    const knightStrength = k => Math.max(1, Math.min(3, Number(k.knightLevel) || 1));

    // Iterate through all players on the board
    Object.keys(allPlayersData).forEach(pId => {
        if (!pId.startsWith('player')) return;
        const player = allPlayersData[pId];
        if (!player || !Array.isArray(player.structures)) return;

        player.structures.forEach(structure => {
            if (structure.type === 'city') {
                totalCities++;
            } else if (structure.type === 'knight') {
                const str = knightStrength(structure);
                totalKnightStrength += str;
                if (structure.active === true) {
                    totalActiveKnightStrength += str;
                }
            }
        });
    });

    // Format: C = 5   K = 5(4)
    textEl.innerHTML = `C = ${totalCities} &nbsp; K = ${totalKnightStrength}(${totalActiveKnightStrength})`;

    // RED if cities exceed active knight defense, GREEN otherwise
    const isDanger = totalCities > totalActiveKnightStrength;
    badge.classList.toggle('is-danger', isDanger);
    badge.classList.toggle('is-safe', !isDanger);
}



/**
 * Highlights the progress book matching the event die roll:
 * - yellow_city -> trade
 * - blue_city   -> politics
 * - green_city  -> science
 * - black_ship  -> no highlight (clears active highlight)
 */
function updateEventDieBookHighlight() {
    if (!isPlayerPage) return;

    const eventFace = allPlayersData.lastDiceRoll?.event_die;
    const redDie = allPlayersData.lastDiceRoll?.dice?.[0];
    const improvements = allPlayersData[PLAYER_ID]?.citiesAndKnights?.improvements || {};
    
    const eventToTrack = {
        'yellow_city': 'trade',
        'blue_city': 'politics',
        'green_city': 'science'
    };

    const targetTrack = eventToTrack[eventFace] || null;

    document.querySelectorAll('[data-progress-book]').forEach(button => {
        const level = Math.min(5, Math.max(0, Number(improvements[button.dataset.progressBook]) || 0));
        const matches = Boolean(targetTrack && button.dataset.progressBook === targetTrack
            && level > 0 && Number.isInteger(redDie) && redDie >= 1 && redDie <= level + 1);
        button.classList.toggle('c2-book-highlight', matches);
        button.style.opacity = matches ? '1' : '0.45';
    });
}

/**
 * Renders the 3 Metropolis markers on the Game page:
 * - Shows the owner player's name above the icon in their color.
 * - Shows "Unowned" and remains grey if no player owns it.
function renderGameMetropolisMarkers() {
    if (!isGamePage) return;

    const tracks = ['trade', 'politics', 'science'];
    const owners = allPlayersData.metropolisOwners || {};

    tracks.forEach(track => {
        const item = document.querySelector(`[data-game-metro="${track}"]`);
        if (!item) return;

        const ownerId = owners[track];
        const isOwned = Boolean(ownerId && allPlayersData[ownerId]);
        const ownerNameEl = item.querySelector('.c2-game-metro-owner');

        item.classList.toggle('is-owned', isOwned);

        if (isOwned) {
            const player = allPlayersData[ownerId];
            const name = shortPlayerName(player.playerName || ownerId);
            ownerNameEl.textContent = name;
            ownerNameEl.style.color = window.CATAN_PLAYER_COLORS?.[ownerId] || PLAYER_COLORS[ownerId] || 'inherit';
        } else {
            ownerNameEl.textContent = 'Unowned';
            ownerNameEl.style.color = 'inherit';
        }
    });
}
 */

/**
 * Toggles top-left between Shuffle tools (Setup/Reset) and Metropolis markers (Play),
 * and sets the owner's name and color when a metropolis is awarded.
 */
function updateGamePhaseAndMetropolisUI() {
    if (!isGamePage) return;

    const gameStarted = allPlayersData._gameStarted === true;
    const builderTools = document.getElementById('gameBoardBuilderTools');
    const metroContainer = document.getElementById('gameMetropolisMarkers');

    // Rule 2 & 3: Show builder buttons if not started/setup; show metropolis when game started
    if (builderTools) builderTools.style.display = gameStarted ? 'none' : 'flex';
    if (metroContainer) metroContainer.style.display = gameStarted ? 'flex' : 'none';

    if (!gameStarted) return;

    // Rule 4 & 5: Render ownership on the 3 metropolis icons
    const tracks = ['trade', 'politics', 'science'];
    const owners = allPlayersData.metropolisOwners || {};

    tracks.forEach(track => {
        const item = document.querySelector(`[data-game-metro="${track}"]`);
        if (!item) return;

        const ownerId = owners[track];
        const isOwned = Boolean(ownerId && allPlayersData[ownerId]);
        const ownerNameEl = item.querySelector('.c2-game-metro-owner');
        if (!ownerNameEl) return;

        item.classList.toggle('is-owned', isOwned);

        if (isOwned) {
            // Rule 4: Show player name above icon in their player color
            const player = allPlayersData[ownerId];
            const name = shortPlayerName(player.playerName || ownerId);
            ownerNameEl.textContent = name;
            ownerNameEl.style.color = window.CATAN_PLAYER_COLORS?.[ownerId] || PLAYER_COLORS[ownerId] || '';
        } else {
            // Rule 5: No name shown, just clean greyed-out icon
            ownerNameEl.textContent = '';
            ownerNameEl.style.color = '';
        }
    });
}



socket.on('catan2_update', refreshCatanState);
socket.on('connect', refreshCatanState);
document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refreshCatanState();
});
window.setInterval(() => {
    if (isGamePage && !document.hidden && !socket.connected) void refreshCatanState();
}, 5000);

socket.on('catan2_score_update_broadcast', () => {
    renderGameScoreboard();
});

socket.on('catan2_activity_log_broadcast', data => {
    if (!isGamePage || !Array.isArray(data?.entries)) return;
    allPlayersData.activityLog = data.entries;
    renderActivityLog();
});

window.addEventListener('load', async () => {
    updateBoardEditingUI();
    await preloadImages();
    stateRefreshReady = true;
    if (isPlayerPage) {
        await onCatanPlayerPageLoad();
    } else {
        await refreshCatanState();
    }
});
window.addEventListener('resize', resizeCanvas);
