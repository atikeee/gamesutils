import os
import sys
import argparse

# 1. Force Proxy Bypass globally for this runtime context
# (Ensures internal Intel proxies do not block the UPnP/SOAP requests)
LOCAL_NETWORK_BYPASS = "localhost,127.0.0.1,192.168.0.,192.168.1."
os.environ["no_proxy"] = LOCAL_NETWORK_BYPASS
os.environ["NO_PROXY"] = LOCAL_NETWORK_BYPASS

try:
    import soco
except ImportError:
    print("❌ Error: The 'soco' library is not installed. Run: pip install soco")
    sys.exit(1)


class SonosController:
    """
    A robust control helper for Sonos speakers.
    Bypasses proxies, manages group coordinators automatically, 
    and handles both TV & Physical Line-In switches.
    """
    def __init__(self, ip_address="192.168.0.168"):
        self.ip = ip_address
        # Initialize direct device connection (Bypasses slow SSDP auto-discovery)
        self.speaker = soco.SoCo(self.ip)

    @property
    def coordinator(self):
        """
        Always fetch and target the Group Coordinator.
        This prevents UPnP Error 803 (Action Not Allowed) when speakers are grouped/paired.
        """
        try:
            return self.speaker.group.coordinator
        except Exception:
            return self.speaker

    def volume_up(self, steps=2):
        """Increases volume by X steps and returns the new volume level."""
        target = self.coordinator
        # set_relative_volume handles safety ceilings (max 100) automatically
        target.set_relative_volume(steps)
        return target.volume

    def volume_down(self, steps=2):
        """Decreases volume by X steps and returns the new volume level."""
        target = self.coordinator
        # set_relative_volume handles safety floors (min 0) automatically
        target.set_relative_volume(-steps)
        return target.volume

    def get_volume(self):
        """Returns the current volume level of the group coordinator."""
        return self.coordinator.volume

    def switch_input(self, source_type):
        """
        Switches speaker audio input sources.
        Supported source_type: 'tv', 'line_in'
        """
        target = self.coordinator
        source = source_type.lower().strip()

        if source == "tv":
            # Target Soundbar TV Audio (HDMI eARC / Optical)
            # Uses Sonos internal URI for TV Input
            tv_uri = f"x-sonos-hdmi:{target.uid}#spotify" # standard TV uri format
            try:
                # Switch source URI to TV stream
                target.avTransport.SetAVTransportURI([
                    ('InstanceID', 0),
                    ('CurrentURI', tv_uri),
                    ('CurrentURIMetaData', '')
                ])
                return {"status": "success", "source": "tv"}
            except Exception as e:
                # Fallback: Some legacy soco instances have switch_to_tv()
                if hasattr(target, 'switch_to_tv'):
                    target.switch_to_tv()
                    return {"status": "success", "source": "tv"}
                raise RuntimeError(f"Could not switch to TV input. Is this a soundbar? Error: {e}")

        elif source == "line_in":
            # Target Physical Aux Jack (Sonos Five, Amp, Port, Era)
            try:
                target.switch_to_line_in()
                return {"status": "success", "source": "line_in"}
            except Exception as e:
                raise RuntimeError(f"Could not switch to Line-In. Does this model have an Aux jack? Error: {e}")
        else:
            raise ValueError("Unsupported input type. Choose 'tv' or 'line_in'.")


# ==========================================
#  CLI TEST RUNNER
# ==========================================
if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Sonos Controller CLI Test Suite")
    parser.add_argument("--vol-up", action="store_true", help="Test volume up command (+2)")
    parser.add_argument("--vol-down", action="store_true", help="Test volume down command (-2)")
    parser.add_argument("--input", choices=["tv", "line_in"], help="Switch audio input source")

    args = parser.parse_args()

    # Automatically construct the IP
    #target_ip = f"192.168.0.{args.octet}"
    #print(f"Connecting to Sonos at {target_ip}...")

    try:
        controller = SonosController()
        # Verify connection by pulling speaker name
        print(f"✅ Connected to: '{controller.speaker.player_name}'")
        print(f"Group Coordinator: '{controller.coordinator.player_name}'")
        print(f"Current Volume: {controller.get_volume()}%")

        # Handle Commands
        if args.vol_up:
            new_vol = controller.volume_up(2)
            print(f"🔊 Volume increased. New Volume: {new_vol}%")

        elif args.vol_down:
            new_vol = controller.volume_down(2)
            print(f"🔉 Volume decreased. New Volume: {new_vol}%")

        elif args.input:
            print(f"🔄 Switching input to: {args.input.upper()}...")
            result = controller.switch_input(args.input)
            print(f"✅ Source change status: {result}")

    except Exception as e:
        print(f"❌ Failed to run command: {e}")
