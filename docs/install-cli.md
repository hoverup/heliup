# Installing `heliup` CLI (Beta Quickstart)

`heliup` requires **Node.js 20 or newer**.

## 1. Install

From npm:

```sh
npm i -g heliup
```

Or from a beta tarball:

```sh
npm i -g ./heliup-0.1.0.tgz
```

Verify the binary is on your `PATH`:

```sh
heliup --version
```

## 2. Run `heliup doctor` first

Before plugging in or flashing hardware, check that Node, native `serialport` / `usb` addons, and host permissions are ready:

```sh
heliup doctor
```

If `doctor` flags a missing permission or driver, fix the OS prerequisite below and re-run it before proceeding.

## 3. OS Prerequisites

### macOS
Works out of the box. No extra drivers or rules are needed for STM32 VCP serial or STM32 DFU.

### Linux
1. Add your user to the serial port group (`dialout` on Debian/Ubuntu/Fedora, `uucp` on Arch):
   ```sh
   sudo usermod -aG dialout "$USER"
   ```
2. Add udev rules for STM32 DFU (`0483:df11`) and STM32 VCP (`0483:5740`):
   ```sh
   sudo tee /etc/udev/rules.d/99-heliup-stm32.rules >/dev/null <<'EOF'
   # STM32 DFU bootloader
   SUBSYSTEM=="usb", ATTR{idVendor}=="0483", ATTR{idProduct}=="df11", MODE="0666", TAG+="uaccess"
   # STM32 Virtual COM Port
   SUBSYSTEM=="tty", ATTRS{idVendor}=="0483", ATTRS{idProduct}=="5740", MODE="0660", GROUP="dialout"
   EOF
   sudo udevadm control --reload-rules
   sudo udevadm trigger
   ```
3. Log out and back in (or reboot), then replug your flight controller.

### Windows
- **Serial (VCP `0483:5740`)**: Typically uses the built-in Windows USB serial driver automatically.
- **DFU (`0483:df11`)**: Install the **WinUSB** driver using [Zadig](https://zadig.akeo.ie/): put the FC into DFU mode, open Zadig, enable *Options → List All Devices*, select the STM32 Bootloader (`0483:DF11`), choose **WinUSB**, and click *Replace Driver*.

## 4. Quickstart: Goosky S2 + RadioMaster TX16S / TX15

Connect your Goosky S2 **Flight Controller** over USB (no flight battery needed for FC/snapshot/plan; follow prompts before powering for ESC checks), and plug in or mount your RadioMaster TX16S / TX15 **Transmitter** when inspecting the handset.

```sh
# 1. Identify the connected Flight Controller and check its current state
heliup detect

# 2. Back up the current configuration snapshot before changing anything
heliup snapshot capture

# 3. Preview what an update would do (read-only)
heliup plan

# 4. Execute the planned update when you are ready
heliup run
```

### Inspecting & Updating ESCs, ELRS Receiver, Internal RF Module, and Transmitter

```sh
# Scan ESCs over passthrough
heliup scan esc

# Scan the ELRS Receiver
heliup scan rx

# Scan the Internal RF Module (legacy alias: heliup tx scan)
heliup scan rf

# Read Transmitter SD Card / Lua state (TX16S / TX15 mounted over USB; legacy alias: heliup radio read)
heliup transmitter read

# Sync Lua suite to the Transmitter SD Card (legacy alias: heliup radio sync)
heliup transmitter sync

# Update the ELRS Receiver firmware
heliup rx update --domain lbt|fcc

# Update the Internal RF Module firmware (legacy alias: heliup tx update)
heliup rf update
```

Run `heliup --help` or `heliup <command> --help` for all options and flags.

## Recovery Card — If a flash is interrupted

| Device | Recovery steps |
| --- | --- |
| **Flight Controller** (`fc`) | Put the board into DFU bootloader mode (hold `BOOT0` while plugging in USB), then run `heliup recover`. |
| **ESC** (`esc-0`, `esc-1`) | Connect the flight pack when prompted and run `heliup esc restore <backup-id>`. |
| **ELRS Receiver** (`rx`) | Re-run `heliup rx update` or recover with ExpressLRS Configurator. |
| **Internal RF Module** (`rf`) | Re-run `heliup rf update` or recover with ExpressLRS Configurator. |
| **SD Card** (`sd`) | `MODELS/` and `RADIO/` are untouched; re-run `heliup transmitter sync`. |

## Exit Codes

- `0` — Success
- `1` — Error
- `3` — Declined/refused safely (nothing was written to your hardware)
- `4` — Partial write (something was written; re-detect before flying)
