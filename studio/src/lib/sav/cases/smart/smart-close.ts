export const SMART_CLOSING_REPLY = "Avec plaisir. Bonne journée, n'hésitez pas si vous avez d'autres questions.";
export const SMART_CLOSURE_NOTE = "Client a confirmé / remercié, ticket fermé par l'Agent SAV";
export const smartCloseEnabled = (env: Readonly<Record<string, string | undefined>>) => env.SAV_V2_SMART_CLOSE === "on";
