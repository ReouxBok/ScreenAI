import { readFile } from "node:fs/promises";
import { closeDb } from "@/db";
import { measureSmartSearch, parseSmartSearchDataset, privateSmartSearchQuestion } from "@/lib/sav/cases/smart/smart-search-measurement";
import { savV2SmartLiveSearchOn } from "@/lib/sav/cases/smart/smart-live-search";
import { smartSearchPrecisionOn } from "@/lib/sav/smart-search-precision";
import { savRetrievalCardSizeFixOn } from "@/lib/sav/request-retrieval";

try {
  const [path] = process.argv.slice(2);
  if (!path || process.argv.length !== 3) throw Error("USAGE: tsx scripts/measure-sav-search.ts <questions.jsonl>");
  const rows = parseSmartSearchDataset(await readFile(path, "utf8"));
  const report = await measureSmartSearch(rows, privateSmartSearchQuestion());
  console.log(JSON.stringify({ liveSearch: savV2SmartLiveSearchOn(process.env), precision: smartSearchPrecisionOn(), cardSizeFix: savRetrievalCardSizeFixOn(), ...report }, null, 2));
  if (report.unavailable) process.exitCode = 2;
} catch (error) {
  const message = error instanceof Error ? error.message : "";
  console.error(/^(USAGE:|SAV_SEARCH_DATASET_)/.test(message) ? message : "SAV_SEARCH_MEASUREMENT_FAILED");
  process.exitCode = 1;
} finally {
  await closeDb();
}
