# Essai local GPT Live en français

La version candidate est **2.2.67**. Elle conserve **GPT Live 1.1**, la voix **marin** et une consigne de français de France. Le moteur de raisonnement associé reste celui du proxy.

## Préparation

```sh
node scripts/local/build-gpt-live.mjs
node scripts/local/run-gpt-live.mjs
```

Laisser le proxy ouvert pendant les essais. Il écoute uniquement sur `127.0.0.1:4317`.

Les clés sont récupérées en mémoire depuis Heroku, en lecture seule. Si la connexion a expiré, lancer `heroku login` et terminer la vérification dans le navigateur, puis relancer le proxy. Les variables `OPENAI_API_KEY` et `EXTENSION_GEMINI_API_KEY` déjà présentes dans le terminal sont également prises en charge. Aucun secret n'est écrit dans la build.

Pour mettre à jour le dossier du bureau en conservant son identifiant Chrome :

```sh
CHARLY_LOCAL_OUT_DIR="$HOME/Desktop/Charly GPT Live FR" node scripts/local/build-gpt-live.mjs
CHARLY_LOCAL_OUT_DIR="$HOME/Desktop/Charly GPT Live FR" node scripts/local/run-gpt-live.mjs
```

Le manifeste précédent fournit la clé publique de l'extension locale. La build locale reste distincte de celle du Store. Ne pas publier ce dossier local sur le Chrome Web Store.

## Charger et tester

1. Dans `chrome://extensions`, activer le mode développeur.
2. Recharger **Charly — GPT Live local (FR)** si elle est déjà chargée, sinon choisir **Charger l'extension non empaquetée** et sélectionner le dossier local construit.
3. Ouvrir une vraie page HTTP(S), puis le panneau de Charly. Les pages `chrome://` et le Web Store ne sont pas pilotables.
4. Accepter le consentement IA et l'autorisation du micro, puis démarrer la voix.
5. Tester les trois niveaux d'autonomie, un formulaire avec date/liste, un changement d'onglet et une consigne en plusieurs étapes.

Vérifier le proxy avec `curl http://127.0.0.1:4317/healthz` : `voiceModel` doit être `gpt-live-1.1` et `voiceConfigured` doit être vrai.

Cette build utilise une authentification de développement locale. Les statistiques et la mémoire distante sont désactivées. Les appels aux modèles sont réels et facturés par les fournisseurs. Les captures masquées utiles sont envoyées au modèle de raisonnement après réduction pour le canal WebRTC.

Le contexte DOM n'est pas tronqué à 12 000 caractères. Les grosses cartes sont transmises en fragments ordonnés. Les champs sensibles et surfaces masquées restent filtrés.

## Contrôles de la candidate

- Le niveau d’autonomie choisi commande les approbations ; une cible ambiguë demande une relecture, pas une permission supplémentaire.
- Chaque changement de permissions est transmis à la voix et au raisonneur GPT, avec une révision ; l’objectif courant est conservé.
- Une action préparée sous d’anciennes permissions ou un clic encore en déplacement est interrompu avant sa prochaine écriture.
- Les restrictions explicites de la conversation sont conservées séparément du mode : « ne l’enregistre pas », « demande-moi avant d’envoyer », puis « tu peux maintenant envoyer ».
- Ces restrictions sont appliquées aux catégories d’action reconnues ; les autres consignes restent dans le contexte conversationnel du modèle.
- Les anciennes cartes d’approbation sont fermées lors d’un changement de permissions. L’agent peut replanifier ; aucune action déjà exécutée n’est rejouée automatiquement.

- Libellé exact prioritaire sur les alias génériques dans les grandes cartes DOM ; jours identiques distingués par leur date complète lorsque disponible.
- Version DOM conservée si la carte est inchangée, lectures ordonnées et contexte/image identiques dédupliqués, sans tronquer la carte.
- Fermeture automatique d’un sélecteur transitoire qui masque une cible, puis une seule reprise avec une cible relue ; l’éditeur principal reste ouvert.
- Attente bornée des effets SPA et reprise dès que le nouveau document est utilisable.
- Réinjection confirmée par un échange avec le pilote de page avant d’annoncer sa réussite.
- « Accès complet » respecte l’enregistrement ordinaire après les saisies d’une même tâche ; une demande purement informative conserve sa protection.
- Accord vocal naturel accepté une seule fois ; refus, réserves et changements de consigne ne valident pas l’ancienne action.
- Vérification finale redemandée au raisonneur si elle manque après des actions ; au plus deux rappels, aucune réexécution automatique des écritures.
- Résolution d'une cible remplacée ou issue d'une ancienne carte, sans choisir arbitrairement entre plusieurs candidats.
- Champs portant le même libellé distingués par un identifiant et une version actuels ; listes natives remplies par option unique.
- Vérification des champs remplacés par le site, sans réécrire une valeur déjà appliquée.
- Résultats d'outils regroupés avant continuation ; pas de réexécution d'une action à cause d'un résultat dupliqué.
- Contexte de fenêtre et tâche conservés après suspension du service worker, sans rejouer les anciennes actions ni approbations.
- Transfert Limova dédoublonné pendant l'exécution et après une redirection du même onglet.
- Vérification finale fondée sur des conditions observables, en voix et dans le parcours texte ADK.

## Tests

```sh
npm test
npm --prefix proxy test
npm run test:e2e
npm run validate:package
```

Les tests Chrome utilisent de vrais scripts d'extension et des services externes simulés. Ils ne suffisent pas à prouver le comportement de GPT Live réel ni la compatibilité avec tous les sites. Les fixtures bloquent les événements analytics.

Le test facultatif `node scripts/local/smoke-gpt-live.mjs` connecte aussi le vrai GPT Live au proxy local, sur un formulaire synthétique isolé. Il vérifie le remplissage, l'enregistrement unique et la confirmation finale. La consigne est envoyée en texte pour isoler le pilotage des pages de la reconnaissance vocale ; la conversation naturelle au micro reste à essayer séparément. Il utilise le même `CHARLY_LOCAL_OUT_DIR` que les deux autres scripts. Avec `CHARLY_SMOKE_SCENARIO=dynamic_calendar`, il teste aussi quatre champs, des dates, une liste native, 146 contrôles voisins et un champ remplacé par le site.

Aucune configuration de production n'est modifiée par ces scripts. Le dossier local et l'archive de production sont des artefacts distincts.
