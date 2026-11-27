# DeskFlow

A sit/stand desk timer for the **BUSY Bar** with optional ESPHome standing-desk control, a textured visual pre-warning, and a one-button meeting lock.

## Features

- **Home screen with quick time setup:** View and adjust Sit and Stand durations before starting, with a subtle marker showing your desk's current position.
- **BUSY-style progress badge:** The `SIT` (blue) and `STAND` (orange) badge fills as time elapses, with a glowing border and optional calm/animated shimmer mode.
- **Visual pre-warning & LED:** Configurable countdown warning (default 30 s) turns the right side into a textured hazard sign (yellow, then red in the final 5 s) with matching status LED and priority `100`.
- **Meeting lock:** Hold `START` to lock the current phase — a padlock icon appears above the timer and prevents the desk from moving at `00:00` until you unlock it.
- **Works with any desk (manual mode by default):** Pick your starting position (`SIT` or `STAND`) on the home screen; when a phase ends, DeskFlow prompts `UP` / `DOWN` until you adjust your desk and confirm with `OK`.
- **Optional ESPHome desk control:** Enable **Move Desk (ESPHome)** in settings to automatically drive an ESPHome standing desk (`Sit` / `Stand` buttons and `Desk Height` sensor) with an elevator animation.
- **Back display summary:** Shows today's standing and sitting totals, current desk height, and timer state.

## Controls

### Home screen
- **Wheel:** Adjust minutes for the selected phase (`SIT` or `STAND`)
- **OK (short):** Switch selection between `SIT` and `STAND`
- **START (short):** Start a fresh timer
- **BACK (short):** Quit the app

### Running timer
- **Wheel:** Adjust remaining time (shows total phase length above the time)
- **START (short):** Pause / resume — or unlock if meeting lock is active (moves immediately if waiting at `00:00`)
- **START (long):** Toggle meeting lock on / off
- **OK (short):** Switch phase immediately (or stop / reverse while the desk is moving)
- **BACK (short):** Return to the home screen

## Settings

Configure DeskFlow in the BUSY Bar web interface:
- **Desk IP / Host:** Address of your ESPHome desk controller (default `desk.local`)
- **Standing Above (cm):** Height threshold separating sitting and standing (default `90`)
- **Move Desk (ESPHome):** Enable automatic ESPHome desk movement (default `false` — manual `OK` confirmation)
- **Sit (min) / Stand (min):** Default phase lengths (default `30`)
- **Pre-warning (sec):** Visual warning duration before switching (`0` disables it, default `30`)
- **Animations:** Toggle between animated shimmer and calm static display (default `true`)

## ESPHome Desk Setup

DeskFlow works out of the box in manual mode (with **Move Desk (ESPHome)** off).

To move your standing desk automatically, enable ESPHome's `web_server` on your desk's ESP32 and expose these three entities:

- **Sensor `Desk Height`:** current desk height in cm (`GET /sensor/Desk%20Height`)
- **Button `Sit`:** moves the desk to your sitting preset (`POST /button/Sit/press`)
- **Button `Stand`:** moves the desk to your standing preset (`POST /button/Stand/press`)

Minimal ESPHome snippet:

```yaml
web_server:
  port: 80

sensor:
  - platform: template # or your desk component's height sensor
    name: "Desk Height"

button:
  - platform: template
    name: "Sit"
    on_press:
      - ... # trigger your sitting preset
  - platform: template
    name: "Stand"
    on_press:
      - ... # trigger your standing preset
```

Then enter your ESP32's local IP or hostname under **Desk IP / Host** in DeskFlow's settings. See [esphome/desk.example.yaml](https://github.com/ruffledgoose/busybar-deskflow/blob/main/esphome/desk.example.yaml) for a full LoctekMotion / FlexiSpot example configuration.

The example builds on [iMicknl/LoctekMotion_IoT](https://github.com/iMicknl/LoctekMotion_IoT) (MIT), which provides the ESPHome component that reads the desk height from LoctekMotion / FlexiSpot controllers. Wiring, pinouts and supported desks are documented there.

## Privacy

DeskFlow sends no data to the internet and has no analytics or cloud service. When **Move Desk (ESPHome)** is on, it talks only to the ESPHome device on your own network (the address you enter under **Desk IP / Host**). Your settings and the daily sit/stand totals stay on the BUSY Bar.

## Build & Install

Requires Node 24 (`nvm use`):

```sh
npm install
npm run typecheck
npm run build
npm run app:install
npm run app:run
```
