/** ESP32 "schreibtisch" (ESPHome web_server) entity names. */
export const DESK = {
  /** sensor "Desk Height": current height in cm. */
  heightSensor: "Desk Height",
  /** button "Sit" / "Stand": the desk's stored positions. */
  sitButton: "Sit",
  standButton: "Stand",
};

/** What the user can change in the app's settings (appmeta/settings.json). */
export interface Config {
  /** Address of the desk's ESP32, e.g. "desk.local" or "http://192.168.1.50". */
  deskHost: string;
  /** Above this height the desk counts as standing. */
  standingAboveCm: number;
  /**
   * Off: switching phases does not move the desk; the animation plays as if it did.
   * For trying out the display without the desk going up and down.
   */
  moveDesk: boolean;
  /** Default sitting phase length in minutes. */
  sitMin: number;
  /** Default standing phase length in minutes. */
  standMin: number;
  /** Visual pre-warning length in seconds (0 disables pre-warning). */
  prewarnSec: number;
  /** On: lively 150 ms shimmer & scrolling hazard stripes. Off: calm static display. */
  animated: boolean;
}

/** Used when the settings cannot be read; keep in step with settings.json. */
export const DEFAULTS: Config = {
  deskHost: "desk.local",
  standingAboveCm: 90,
  moveDesk: false,
  sitMin: 30,
  standMin: 30,
  prewarnSec: 30,
  animated: true,
};

/** Phase lengths in minutes. Editable on the home screen and in settings.json. */
export const PHASE_MIN = { default: 30, min: 1, max: 240 };

/**
 * Desk heights in cm for the color blend while the desk moves. The app learns the real
 * ones from where the desk stops; these are only the starting guess.
 */
export const DESK_CM = { sit: 72, stand: 110 };
