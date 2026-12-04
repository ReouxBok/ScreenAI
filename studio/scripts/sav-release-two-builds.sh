#!/usr/bin/env bash
# SAV-195 (Astra r1) — essai de release à deux vraies versions de code, en local, données fictives.
# Le stock est écrit par le binaire N (commit <ancien-sha>), puis :
#   témoin   : un passage sous N, puis un deuxième sous N ;
#   candidat : un passage sous N+1 (cet arbre, interrupteur allumé), puis un retour à N (R2).
# Compare après chaque passage : versions, tentatives, états, journal et ses empreintes, bail, preuve de reprise, reprise de
# lecture, décisions humaines, appels au modèle, décision. Code de sortie 1 si un stock diverge.
# Usage : scripts/sav-release-two-builds.sh <ancien-sha>   (depuis studio/ ; sous le verrou /private/tmp/sav-heavy.lock)
# Aucun npm install : l'arbre N réutilise le lien studio/node_modules. Rien n'est écrit dans le dépôt.
set -euo pipefail
OLD_SHA=${1:?usage: scripts/sav-release-two-builds.sh <ancien-sha>}
NEW_TREE=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d /private/tmp/sav-two-builds.XXXXXX)
# Chaque essai pèse environ 3 Go : le dossier temporaire est supprimé à la sortie, quoi qu'il arrive (SAV_TWO_BUILDS_KEEP=1 pour le garder).
[ "${SAV_TWO_BUILDS_KEEP:-}" = 1 ] || trap 'rm -rf "$WORK"' EXIT
HARNESS=src/lib/sav/intake/release-continuity.harness.test.ts
# Même instant de référence pour toutes les phases : sinon les bornes de N changent d'un processus à l'autre et le témoin fait une release.
export SAV_TWO_BUILDS_T0=$(node -e 'console.log(Date.now())')
mkdir -p "$WORK/old" "$WORK/data"
git -C "$NEW_TREE" archive "$OLD_SHA" studio | tar -x -C "$WORK/old"
ln -s "$(readlink "$NEW_TREE/node_modules")" "$WORK/old/studio/node_modules"
# Le harnais de cet arbre pilote les deux binaires ; seul le code de production diffère.
cp "$NEW_TREE/$HARNESS" "$WORK/old/studio/$HARNESS"

run() { # run <arbre> <phase> [FROM STEP TO]
  (cd "$1" && SAV_TWO_BUILDS_DIR="$WORK/data" SAV_TWO_BUILDS_PHASE="$2" SAV_TWO_BUILDS_FROM="${3:-}" SAV_TWO_BUILDS_STEP="${4:-}" SAV_TWO_BUILDS_TO="${5:-}" \
    ./node_modules/.bin/vitest run "$HARNESS" --configLoader runner --maxWorkers=2 >"$WORK/$2-${5:-stock}.log" 2>&1) \
    || { echo "phase $2 ${5:-stock} en échec :"; tail -40 "$WORK/$2-${5:-stock}.log"; exit 2; }
}
OLD="$WORK/old/studio"
run "$OLD" write
run "$OLD" pass stock 0 temoin1
run "$OLD" pass temoin1 0 temoin2
run "$NEW_TREE" pass stock 1on candidat1
run "$OLD" pass candidat1 0 candidat2

node - "$WORK/data" <<'NODE'
const fs = require("node:fs"), dir = process.argv[2];
const read = name => JSON.parse(fs.readFileSync(`${dir}/${name}.json`, "utf8"));
let regressions = 0;
for (const [label, control, candidate] of [["N+1", "temoin1", "candidat1"], ["R2 (N+1 puis N)", "temoin2", "candidat2"]]) {
  console.log(`\n${label}`);
  for (let i = 0; fs.existsSync(`${dir}/stock${i}.json`); i++) {
    const a = read(`${control}${i}`), b = read(`${candidate}${i}`);
    const differs = Object.keys(a.after).filter(key => JSON.stringify(a.after[key]) !== JSON.stringify(b.after[key]));
    if (differs.length) regressions++;
    console.log(`${String(i).padStart(2)} ${a.name.padEnd(48)} ${differs.length ? `DIFFÈRE (${differs.join(", ")})` : "identique"}`);
  }
}
console.log(`\n${regressions} écart(s). Données : ${dir}`);
process.exit(regressions ? 1 : 0);
NODE
