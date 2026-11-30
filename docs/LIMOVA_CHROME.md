# Limova dans Chrome (DEL-2348)

L’agent de l’app Limova (pas Charly) peut lire et agir dans le Chrome de la personne, comme « appareil navigateur » de l’API Limova. Le moteur (lecture des pages, actions, cadres, touches, fichiers, captures masquées) vient du travail Chrome de Limova Team (TEAM-724, TEAM-726, TEAM-751) ; seul ce dont Limova a besoin est ici : ni chat dans le panneau, ni enregistreur, ni coffre de connexions, ni envoi de session, ni « Pointer un élément ». Contrat côté serveur : API Limova, module `device` (plan `docs/plans/DEL-2328-limova-desktop.md` du dépôt api).

## Versions

Le produit n’existe que dans les versions de test, jamais publiées :

| Commande | Produit | Environnement |
| --- | --- | --- |
| `bash scripts/build-extension.sh` | non (version du Store) | — |
| `LIMOVA_PRODUCT=on bash scripts/build-extension.sh` | oui | production (tests de bout en bout) |
| `LIMOVA_ENV=staging bash scripts/build-extension.sh` | oui | `staging.new.limova.ai`, `api.staging.new.limova.ai` |
| `LIMOVA_ENV=local bash scripts/build-extension.sh` | oui | site `localhost:3010`, api `localhost:3033` |

Une version de test réécrit `src/team/build-config.js` dans `build/` seulement, étend le manifeste (`scripts/limova-manifest.mjs` : `tabGroups`, `alarms`, `downloads`, Chrome 116, API Limova dans `connect-src`, page de retour d’appairage accessible depuis le site Limova) et range son archive dans `dist/local-DO-NOT-PUBLISH/`. La version du Store garde le manifeste de Charly et son panneau ne charge pas `limova-entry.js`. `scripts/validate-package.mjs` vérifie les deux formes et refuse une version de test sans `--test-build` ou `--local`.

## Fichiers (`src/team/`)

| Fichier | Rôle |
| --- | --- |
| `products.js` | Le produit « Limova », ses origines fixes, les sites bloqués. |
| `build-config.js` | Ce que la version contient (produit, environnement, local). |
| `product-api.js` | Comment l’API Limova se parle : routes à la racine, camelCase, enveloppe `{statusCode, message, data}`. |
| `pairing.js`, `pair-callback.html`, `pair-callback.js` | Appairage PKCE par un onglet du site Limova. |
| `connections.js` | Le jeton `lmd_…`, le niveau et la pause, dans `chrome.storage.local`. |
| `device-socket.js` | La connexion WebSocket (jeton en second sous-protocole, ping, reconnexion, cache des résultats). |
| `team-service.js` | Câble le tout dans le service worker ; badge « IA » ; alarme de reconnexion. |
| `team-controller.js` | Niveau, fenêtre d’accord, prise de main, « Tout arrêter », « Reprendre ». |
| `approvals.js`, `approval.html`, `approval.js` | La fenêtre d’accord de l’extension (`browser.approvals.v1`). |
| `browser-engine.js`, `page-snapshot.js`, `page-actions.js`, `frame-tree.js`, `risk.js` | Le moteur : lire, agir, juger le risque. |
| `agent-cursor.js`, `page-cursor.js` | Le pointeur visible au rythme d’une personne. |
| `limova-entry.js` | « Connecter Limova à Chrome » dans le menu de Charly, et le bandeau. |

## Comportement

- **Connexion.** « Connecter Limova à Chrome » ouvre `https://new.limova.ai/desktop/pair?…&platform=chrome&extension_id=…` ; une fois connecté, l’entrée affiche l’état et « Déconnecter Limova de Chrome ». Si un autre Chrome a pris la connexion, l’état dit « Utilisé par un autre Chrome », « Déconnecter » reste proposé, et une entrée à part « Reconnecter Limova à ce Chrome » la reprend (un échec est dit sous l’entrée). La page de retour nomme « Limova » et son groupe.
- **Accord sur l’appareil.** Le hello annonce `browser.approvals.v1`. Le serveur envoie chaque action avec son `risk` (`read`, `write` ou une raison : `external_form`, `send`, `delete`, `pay`, `account`…), et le niveau par `set_autonomy`. L’extension garde la lecture la plus stricte entre celle du serveur et celle de l’élément réel, puis demande dans sa propre fenêtre (jamais dans la page) : « Demander une approbation » avant toute action, « Approuver pour moi » avant une action risquée (et `request_tab`), « Accès complet » jamais, envoyer, supprimer et publier compris. Un paiement est refusé à tous les niveaux (`payment_confirmation_required`). Le serveur peut aussi envoyer `needs_approval: true` (jamais en « Accès complet ») : la fenêtre demande alors quel que soit le niveau, avant une action, `request_tab`, `open_tab` ou `navigate`. Pendant la demande, `progress` `waiting_approval` ; « Refuser », Échap ou la fenêtre fermée répondent `denied_by_owner`, et sans réponse en 90 s (moins que les 120 s du serveur), `approval_timeout`. Une seule fenêtre à la fois. La fenêtre liste toutes les étapes et le texte entier qui sera saisi ; « Refuser » a le focus, Entrée n’autorise jamais, et « Autoriser » ne compte qu’après 600 ms d’affichage avec le focus (vérifié aussi par le service worker, qui n’accepte une réponse que de la fenêtre ouverte pour cette demande). Après « Autoriser », l’élément est relu : une lecture plus stricte, ou un changement de ce que la fenêtre montrait, redemande. Une nouvelle connexion demande avant chaque action tant que le serveur n’a pas envoyé le niveau. Un niveau plus élevé envoyé par `set_autonomy` (« Approuver pour moi », « Accès complet ») ne s’applique qu’après « Confirmer » dans la même fenêtre, sous la forme de la carte de consentement du Mac (ce que Limova pourra faire dans ce Chrome, paiements refusés, risques ; « Annuler » a le focus) : la réponse est `applied`, `rejected` (« Annuler », fenêtre fermée, niveau plus récent) ou `timeout`. Un niveau plus bas s’applique tout de suite. La fenêtre passe au premier plan (Chrome compris) dès qu’elle s’ouvre. Entrée dans un champ de recherche (type `search`, rôle `searchbox`, formulaire de recherche) lance une recherche : c’est une écriture, jamais un envoi, et la fenêtre l’écrit « Lancer la recherche « … » » ; le champ et son formulaire portent `search: true`. « Prendre rendez-vous », « Réserver », « Book » ont la raison `book`, jugée comme un envoi.
- **Onglets.** Charly ne suit jamais la personne dans un onglet du groupe « Limova », et lâche son onglet quand l’agent le prend ; il suit de nouveau l’onglet libre suivant. Sans connexion, aucune vérification n’est faite.
- **Bandeau.** Tant que Limova agit, que la personne a pris la main ou que Limova est en pause, un bandeau du panneau de Charly le dit, avec « Prendre la main », « Rendre la main », « Tout arrêter » et « Reprendre ».
- **Pointeur.** Avant chaque action sur un élément, un pointeur glisse vers lui sur une courbe douce, l’entoure d’un anneau orange, puis clique ou attend le temps de frappe du texte. Délais dans `agent-cursor.js`. Jamais sur un mot de passe, une carte ou un code, ni dans un onglet en arrière-plan, ni dans une capture. « Stop » pendant le pointeur annule l’action ; l’action n’attend jamais plus d’1 s. Après l’action, la page est jugée calme sans tenir compte des animations (1,5 s au plus).
- **Lecture de la page.** `read_page` liste aussi les cases à cocher que la page cache derrière une case dessinée, les boutons qui n’ont qu’une icône et les éléments que la page rend cliquables (menu déroulant, `onclick`, arrêt de tabulation). Un élément sans nom reçoit un nom construit d’après ce qu’on voit autour (« case à cocher (en-tête du tableau) », « bouton icône « dots » (Transactions) ») et `generated_name: true` ; les actions le vérifient sous ce même nom. Le risque d’un nom construit se lit sur sa nature et son indice (`own_name`, « bouton icône « corbeille » »), jamais sur le texte autour : une case dans la ligne « Paiement fournisseur » n’est pas un paiement. Contrepartie : un bouton icône sans indice posé à côté de « Payer 49 € » est lu comme une écriture ; le serveur peut toujours le marquer risqué. Les éléments apparus avec la dernière action (un menu, une fenêtre) portent `revealed: true`. Après une action, `verification.messages` ne contient que ce que la page a dit après l’action, jamais un nombre seul.
- **Navigation.** `open_tab` et `navigate` attendent que la page soit utilisable (des éléments, stables d’un regard à l’autre, pas de zone `aria-busy` qui couvre la page), 6 s au plus ; sinon la réponse porte `loading: true`. Un clic qui change de page (un lien, « Page suivante » d’une application) attend de même la nouvelle page.
- **Dates, pages, bandeaux (repris de Charly).**
  - L’onglet de l’agent est affiché dans sa fenêtre avant une lecture ou une action : Chrome ralentit un onglet caché (pas d’animation, pas de chargement différé). `read_page` dit `hidden_tab: true` quand Chrome le cache quand même.
  - Les cases d’un calendrier (`role="gridcell"`, `data-date`…) sont listées, nommées avec leur mois (« 15 (février 2027) ») ; l’état ARIA est rendu (`is_selected`, `current`, `expanded`, `pressed`, `checked`).
  - Quand la page a plus d’éléments que le budget, la fenêtre ouverte d’abord, puis les contrôles de pagination (`pagination: true` : « Page suivante », « 2 », `rel=next`), puis ce qui est à l’écran ; le texte laisse tomber menus, en-tête et pied de page avant le contenu.
  - Une fenêtre ouverte (dialogue, bandeau qui couvre la page) est dite dans `surface` ; les éléments derrière elle portent `behind: true`. Un clic sur un élément couvert par une couche au-dessus de la page répond `target_occluded` et ne clique pas ; si c’est un menu, une liste ou un calendrier ouvert, il est fermé (Échap, puis un clic sur une zone neutre) et le clic est retenté une fois.
  - Les clics suivent l’ordre d’un vrai clic (survol, appui, relâchement, clic) sur l’élément le plus profond sous le point.
  - Les racines shadow ouvertes sont lues (bandeaux de cookies).
  - Après une action, une zone `aria-busy` est attendue (6 s au plus) ; sans aucun changement, la page est regardée encore à 250, 450 et 700 ms, puis `verification.effect: "none"`. Une saisie que la page n’a pas gardée donne `input_kept: false`.
  - Des ids périmés (la page a refait sa liste) : la page est relue et chaque contrôle retrouvé par son nom, une seule fois et seulement s’il est unique (`remapped: true`, `snapshot_stale: true`).
  - Un champ d’autocomplétion (aéroport, ville) reçoit le texte caractère par caractère ; un champ de date refuse un autre format que le sien ; une liste de choix ne prend qu’un libellé exact ou une seule correspondance.
  - Le défilement sans élément fait défiler la zone principale qui défile quand la fenêtre ne défile pas (`scroll.region: true`).
  - Après un clic sur un jour de calendrier, les champs qui affichent les dates (le bouton qui a ouvert le calendrier, « Dates de voyage », un champ date) sont relus : `verification.value_after` (`[{ field, value }]`, 4 au plus). Jamais un champ sensible.
- **Fenêtre de l’agent.** Les onglets de l’agent s’ouvrent dans une fenêtre Chrome à lui, normale et visible, ouverte sans prendre le focus et réutilisée ; jamais dans la fenêtre de la personne. Il garde au plus 3 des onglets qu’il a ouverts : les plus anciens, et ceux inutilisés depuis 15 min, se ferment quand il en ouvre un nouveau. Un onglet que la personne lui a confié (`request_tab`) n’est jamais fermé. La liste de ces onglets est gardée dans `chrome.storage.session` et reconstruite à partir du groupe de sa fenêtre, pour que la limite tienne quand Chrome met le service worker en veille.
- **Téléchargements.** Un fichier qu’une action de l’agent télécharge est signalé dans `verification.downloads` de cette action (dans `data.downloads` pour `open_tab`, avec `tab_closed: true` quand Chrome a refermé l’onglet qui ne servait qu’au téléchargement) : nom (sans le chemin, 120 caractères au plus), taille et état (`in_progress`, `complete`, `interrupted`), 5 fichiers au plus. L’extension attend 3 s au plus qu’il se termine et ne lit jamais son contenu. La permission `downloads` n’est que dans les versions qui contiennent Limova : la version publiée de Charly ne la demande pas et n’affiche aucun nouvel avertissement. Un fichier téléchargé au même moment par la personne ou par une autre action de l’agent peut être attribué à cette action. Au-delà de 5 fichiers, `downloads_omitted` dit combien n’ont pas été listés.
- **Sites bloqués.** LinkedIn, `lnkd.in`, `new.limova.ai`, `api.new.limova.ai` et leurs adresses de préproduction (et localhost dans la version locale).

## Tests

- `npx vitest run tests/unit/team` : moteur, fenêtre d’accord, socket, appairage, service.
- `npm run test:e2e` : la suite complète sur la version du Store, puis sur une version avec le produit (`tests/e2e/limova.spec.js`).
