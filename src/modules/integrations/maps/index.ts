/** The map service this server is set up for (INT-11, D-171), or none. */
import { env } from "../../../config/env";
import { barikoiMaps, fakeMaps, googleMaps, type MapsAdapter } from "./maps";

export * from "./maps";

let built: MapsAdapter | null | undefined;

function build(): MapsAdapter | null {
  switch (env.MAPS_MODE) {
    case "fake":
      return fakeMaps();
    case "google":
      return googleMaps(env.GOOGLE_MAPS_API_KEY ?? "");
    case "barikoi":
      return barikoiMaps(env.BARIKOI_API_KEY ?? "");
    case "none":
      return null;
  }
}

/** The map adapter, or null when address search is off. */
export function mapsAdapter(): MapsAdapter | null {
  if (built === undefined) built = build();
  return built;
}
