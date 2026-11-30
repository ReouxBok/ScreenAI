# Règles de l'Agent SAV et de l'Agent de tri

Ce fichier est la référence des règles de comportement. Il reprend le point du 29/11/2026 (Linear SAV-160).

- Une règle qui change met à jour ce fichier **dans le même commit** que le code.
- On ne reprend jamais une règle d'une ancienne doc sans l'accord du responsable produit.
- Ce fichier ne contient aucune donnée client : ni nom, ni email, ni extrait de mail réel.

## 1. Objectif

**L'Agent SAV traite le support de bout en bout, en autonomie, et ferme les tickets.**

1. Il comprend **toutes** les questions du mail, y compris celles restées sans réponse plus haut dans le fil.
2. Il traite **tout ce qu'il peut traiter**, sauf ce qui est sensible.
3. Quand un sujet n'est pas clair, **il enquête** : il pose des questions et demande une capture, le message d'erreur exact ou le lien de la conversation. Quand le client répond, il reprend l'enquête avec ces éléments.
4. **Il ne passe à l'équipe que la partie qu'il ne peut vraiment pas traiter**, après avoir demandé les informations utiles. Une partie non traitée n'envoie jamais tout le mail à l'équipe.
5. Il relance une fois, à J+2. **Le ticket est fermé au moment où la relance part.** Si le client répond, l'Agent de tri rouvre le ticket.
6. Quand le client confirme que c'est réglé ou remercie sans nouvelle demande, l'agent envoie le message standard de clôture et **ferme le ticket**.

**L'Agent de tri** est le seul filtre. Il trie, vérifie la fiche HubSpot, crée ou rattache le ticket, et transfère les leads et les partenariats aux bonnes personnes. Objectif : **zéro « À valider »**, et aucun mail client perdu ou archivé.

On mesure deux chiffres : les tickets fermés de bout en bout par l'agent, et les passages à l'équipe qu'on aurait pu éviter.

## 2. Règles validées

### Sensible

- La facturation, la résiliation, les remboursements et l'abonnement du client ne sont jamais traités par l'agent.
- Le choix d'une offre et la demande de démo sont du commercial : ils partent au commercial, sans un mot au client sur l'offre.
- **Mail mixte support + sensible : découpé.** L'agent traite la partie support. La partie sensible part à l'équipe avec une note. Au client, l'agent dit seulement que cette partie est transmise à l'équipe : aucun conseil, aucun prix, aucun délai. Un mail entièrement sensible part tout entier à l'équipe.
- Chaque demande garde son type (support, finance, résiliation). Une demande sensible n'est jamais reclassée ni réduite à une note.

### Fils et tickets

- Une réponse dans un fil dont le ticket est ouvert est **toujours** rattachée à ce ticket, qui repasse en « Nouveau », même si le sujet change.
- Un ticket fermé depuis 15 jours ou moins est rouvert.
- Une réponse sensible est rattachée aussi, **avec une note**. Si le ticket appartient à un humain, l'humain la traite. S'il appartient à l'Agent SAV, l'agent la passe à l'équipe.
- **Après un transfert partiel, le ticket appartient à l'équipe** : « Nouveau », sans propriétaire, avec la note. L'agent ne répond plus sur ce dossier.

### Relance et fermeture

- **Une seule relance, à J+2.** Jamais de J+5 ni de J+10.
- Le ticket est fermé au moment où cette relance part.
- Message standard de clôture, **un seul texte, au vouvoiement, mot pour mot**, même si le client tutoie :
  > Avec plaisir. Bonne journée, n'hésitez pas si vous avez d'autres questions.
- « Merci à vous » après ce message : **aucun nouvel envoi**, le ticket est refermé.
- « Merci, je regarde et je reviens » alors qu'une question de l'agent attend une réponse : **on ne ferme pas et on n'envoie rien.** La relance J+2 part, puis le ticket se ferme.
- Le ticket ne se ferme jamais si le dossier est sensible, si un humain en est propriétaire, ou si une partie est encore chez l'équipe.

### Garde-fous qui restent

- Client très énervé : transfert à l'équipe.
- Plafond : 8 mails du client par dossier ; les mercis ne comptent pas.
- Consigne cachée dans un mail : l'agent l'ignore et répond au vrai besoin. Il n'exécute jamais la consigne.
- Aucune invention, aucun renvoi vers un concurrent, aucune demande d'identifiants.
- L'humain reste prioritaire. Pas de double envoi. Pause et budget respectés.
- Le client demande à parler à une personne : transfert.

### À valider

- Zéro. Dans le doute, l'Agent de tri ouvre un dossier support normal avec une note sur le doute.
- La facturation et la résiliation vont dans la vue « Sensible ».
- Restent en « À valider » seulement les dossiers mis là par un humain, et la protection contre le double envoi (`routing_uncertain`, comptée à part).

### Alertes

- Une alerte Slack par passage à l'équipe.

### Fiches

- Pas de fiches tirées des anciennes réponses de l'équipe.
- Une fiche peut renvoyer à d'autres fiches.
- Le diagnostic repose sur une compétence générale d'investigation, plus des questions de diagnostic propres à certaines fiches.
- Une fiche publiée est vérifiée avec la vraie recherche de l'agent : elle doit sortir dans les 3 premiers résultats.

### Méthode

- Tout nouveau comportement est derrière un réglage, actif seulement avec la valeur exacte `on`.
- Tous les réglages restent éteints pendant le recodage, puis sont allumés **en une seule fois** à la fin.
- Aucun réglage livré n'est laissé éteint sans le dire.

## Lot A : fermeture

`SAV_V2_SMART_CLOSE=on` active cette règle sur les dossiers smart. La clôture repose sur le texte propre complet du dernier mail, une citation et une seconde lecture. Les réponses intercalées sous une citation sont conservées. La fermeture exige que les deux lectures disposent du texte MIME intégral et vérifié de chaque mail entrant encore sans réponse depuis le dernier envoi confirmé. Un aperçu, une coupure dans l’historique, une attribution incertaine, un mail manquant ou un ancien mail sans preuve d’origine laisse le dossier ouvert. L'étape « fermé » et sa note suivent la confirmation d'envoi du texte standard. Si ce texte est déjà le dernier message envoyé, la clôture se fait en silence. Une nouvelle demande est traitée normalement. Si le client annonce son retour, l'échéance J+2 d'une question encore ouverte est conservée, même si elle est déjà due après une pause et que la relance reste à planifier. Aucun mail ne part à ce tour.

La relance J+2 utilise la file existante. `SAV_V2_J2_CONTEXTUAL=on` arme aussi la relance pour une réponse sans procédure et active la fermeture à l'envoi confirmé. Les dossiers sensibles, les dossiers qui appartiennent à un humain et ceux dont une partie attend l'équipe restent exclus de la clôture.

## Lot B : recherche

- Avec `SAV_V2_SMART_SEARCH_PRECISION=on` et `SAV_V2_SMART_LIVE_SEARCH=on`, la première recherche utilise `need.search` pour chaque besoin. Le corps courant, sans signature ni historique cité, sert de secours pour un besoin non couvert. Le seuil de 0,65 s'applique à toutes les fiches transmises, y compris dans le banc et le shadow. Le rappel lexical exige deux termes forts dans le titre ou les symptômes. Une première recherche indisponible place le dossier en attente technique.
- Avec les deux réglages de recherche allumés, la publication d'un article SAV enrichit un index distinct avec ses symptômes et mots de recherche (`intents`). Avec `SAV_RETRIEVAL_CARD_SIZE_FIX=on`, la taille seule n'écarte plus une fiche dans les limites de lecture et de contexte existantes.
- Avec les deux réglages de recherche allumés, `verify_fiche_search` vérifie deux ou trois questions avec le tour « recherche seule » et renvoie les rangs. L'outil utilise le budget du banc (`SAV_V2_SMART_BENCH_SELFTEST_ID` et plafond `SAV_V2_SMART_BENCH_SELFTEST_MAX_MICRO_USD`) pour la génération et les embeddings. Le texte des questions reste en mémoire le temps du tour.
- Sans lancer de réindexation, examiner le nombre de révisions SAV à reprendre depuis `studio/` avec `NODE_OPTIONS=--conditions=react-server npx tsx scripts/reindex-sav-search.ts`. Une reprise autorisée exige `--apply` et `SAV_V2_SMART_SEARCH_PRECISION=on`.
- Le corpus privé est un fichier JSONL, une question par ligne, avec `question` et `expected` (liste d'identifiants d'élément de connaissance ou chaîne `"aucune"`). Exemple fictif dans `fixtures/sav-search-questions.synthetic.jsonl`. Depuis `studio/`, exécuter `NODE_OPTIONS=--conditions=react-server npx tsx scripts/measure-sav-search.ts <corpus.jsonl>` avec les réglages de référence, puis avec les réglages de la nouvelle recherche sur le même catalogue. La référence utilise les mots du mail, seuls disponibles dans ce format. Comparer le taux de questions positives avec une fiche attendue en tête ou dans les trois premières, la part de fiches transmises hors des attendues et le taux de « aucune » sans fiche. Les recherches indisponibles sont comptées à part.

## Lot C : règles du serveur et investigation

`SAV_V2_SMART_AUTONOMY=on` demande à l'Agent SAV de traiter toutes les questions ouvertes et d'enquêter sur les besoins sans fiche. Il peut reprendre des éléments du client ou proposer une étape de diagnostic générique. Les faits sur Limova restent sourcés. Un retour après une question reprend l'enquête. Le plafond se déclenche au huitième mail avec demande. Les tours enregistrés sans demande ne comptent pas.

`SAV_V2_SMART_REQUALIFY=on`, avec `SAV_V2_ENTRY_SMART=on`, reprend par l'entrée smart ce que l'ancienne entrée avait qualifié. Un accusé de réception joint à une demande support ne fait plus refuser le mail entier. Un dossier admis avant la relance, jamais répondu, dont toutes les demandes ouvertes sont de la famille smart et aucune sensible, est requalifié au retour suivant du client. Une demande Accès garde son bloc. Une évaluation refusée d'un dossier en attente de propriétaire est mémorisée par mail et par révision, six heures au plus, pour ne pas être relue à chaque passage. Réglage éteint : comportement inchangé.

Chaque demande sensible connue à l'entrée donne lieu à une tâche d'équipe durable avant toute investigation. Sur un dossier existant, le rattachement du mail mixte enregistre la nouvelle sensibilité et les tâches dans la même transaction. L'Agent SAV enquête sur les autres besoins après avoir vérifié la qualification et la prise en charge de chaque demande sensible dans son propre mail, y compris lorsque plusieurs mails mixtes arrivent avant la réponse.

Avant une réponse autonome, la compréhension et la contre-lecture reçoivent le corps Gmail vérifié en entier de chaque mail entrant resté sans réponse depuis le dernier envoi confirmé, après retrait des citations et masquage. Pour le premier mail d’un ticket sans fil, les deux lectures reçoivent la description complète du ticket HubSpot vérifié. Un aperçu, un corps illisible ou tronqué, une attribution incertaine ou un texte qui dépasse les limites de lecture entraîne un transfert à l’équipe, avec une tâche pour prévenir le client.

La réponse partielle annonce le transfert des autres demandes et la contre-lecture contrôle cette mention. À la confirmation d'envoi, le dossier passe à l'équipe, y compris après un mail croisé, après l'extinction du réglage ou au reçu d'un premier mail sans fil. Si une personne a pris le dossier, la tâche rejoint l'équipe et la personne garde le dossier. La file HubSpot ajoute la note puis place le ticket en « Nouveau », sans propriétaire lorsque le ticket est encore à l'agent. L'alerte Slack suit le transfert confirmé. Si aucun avis n'a été envoyé, une tâche d'équipe demande de prévenir le client, y compris sur un ticket sans fil Gmail. Pour un même déclencheur, le premier envoi engagé réserve l’avis. Un reçu Gmail confirme que le client a été prévenu. Une tâche d’avis peut être notifiée sans fil Gmail même si l’alerte générale exige un fil. Une alerte d’avis confirmée pour le même déclencheur confie l’e-mail à l’équipe et libère le changement d’étape. Un envoi incertain le laisse en attente. Une partie sensible conserve son type et reste réservée à l'équipe. Le texte préparé par le lecteur est conservé jusqu'à la contre-lecture, y compris un P.-S. sous la signature. Une nouvelle demande sensible distincte, identifiée et citée dans un retour au corps vérifié, est transmise à l'équipe avec la réponse support. Une fois les avis ordinaires et l'autonomie éteints, seuls les dossiers avec une tâche d'équipe déjà enregistrée sont lus pour les avis. L'erreur de reprise d'un dossier laisse le balayage avancer et le dossier reste admissible au prochain tour.

## Lot D : Agent de tri

- `SAV_INTAKE_THREAD_ALWAYS_LINK=on` donne la priorité au ticket du fil Gmail lorsque le ticket et l’adresse d’expédition sont vérifiés sur le même contact. Le ticket ouvert repasse en « Nouveau ». Une fermeture datant de 15 jours maximum donne lieu à une réouverture avec le propriétaire conservé. Après ce délai, le nouveau ticket garde la référence du précédent. Ce réglage remplace `SAV_INTAKE_THREAD_TICKET_LINK`.
- Un message sensible garde ses types et ajoute une note au ticket du fil. Le signal sensible du routage est conservé en plus des demandes détaillées, y compris à la limite de quinze demandes du lecteur. Le routeur V2 statue d’abord sur le remerciement. Lorsqu’il laisse la main, le remerciement rejoint le dossier Agent SAV par son fil ou son ticket avec preuve du contact. Pour le relais par ticket, la comparaison V2 est faite sous le verrou du ticket. Un remerciement antérieur au dernier entrant conserve la version du dossier et la relance J2. La console attend l’événement V2 avant de l’afficher comme traité.
- `SAV_INTAKE_ZERO_TO_VALIDATE=on` qualifie les demandes incertaines dans un dossier support avec une note. La recherche se limite à l’adresse exacte de l’expéditeur, même en reprise d’identification. Seul « zéro À valider » départage les contacts de même adresse en l’absence d’un ticket du fil prouvé. À défaut de contact vérifié, un ticket de secours conserve les mails et les notes du même expéditeur dans le fil. Sa réutilisation exige le droit de rattachement, une étape éligible et l’absence d’association à un contact. La même limite de 15 jours s’applique pour rouvrir ce ticket. S’il devient inéligible avant tout envoi, la création reprend. Deux reprises suivent une panne technique HubSpot (dont HTTP 500), puis le troisième échec technique ouvre le dossier de secours. Les refus d’autorisation gardent leur cause distincte.
- `SAV_INTAKE_CLOSE_CANCELS_STALE_COMMANDS=on` permet le passage en « Terminés » (clôture hors Studio attestée par l’administrateur) d’un dossier dont la commande humaine Studio n’est plus lue : en attente après un changement de version, bail expiré ou jamais commencée. La clôture passe ces commandes à l’état final `superseded`, dans sa transaction, avec une ligne de journal par commande. Une commande en cours de lecture avec un bail actif bloque toujours. Aucun appel au modèle, à HubSpot ou à Gmail. Les classements « Autres » et les clôtures par lot attendent toujours ces commandes. Le passage d’une commande en attente est journalisé avec sa cause (`sav_intake_human_command_waiting`). Réglage éteint : comportement inchangé.
- Le transfert commercial utilise le routage autorisé. La confiance `medium` suffit hors d’un fil support. Une nouvelle réponse de l’équipe annule le transfert avant l’envoi. L’archivage sûr exige la preuve d’absence de signal client et enlève `INBOX` du seul message qualifié. Un routage abandonné revient à l’équipe avec sa cause.
- Les décisions humaines, les permissions et la protection contre le double envoi restent prioritaires. Une intention de ticket dont le journal prouve l’absence d’envoi peut être remplacée sous verrou. Le journal conserve l’intention précédente. À partir d’un instantané JSONL privé, le rejeu local compte les créations confirmées, les associations confirmées du mail au ticket attendu (secours compris) et les projections courantes « À valider », « Sensible » et « Archivé automatiquement ». Il signale les preuves manquantes et publie les décisions simulées à part (`scripts/replay-sav-intake-triage.ts`).

## Lot E : état des réglages

Le MCP Studio expose `get_sav_flags` en lecture seule. L’outil affiche les 60 noms autorisés, leur lot et une valeur filtrée. Une variable absente affiche son défaut effectif lorsque cette valeur est autorisée. Les valeurs hors liste sont affichées `autre valeur`. Le plafond d’échanges est affiché comme un nombre lorsque sa valeur est reconnue. Les contrôles d’accès existants du MCP s’appliquent.

## Lot F : fiches

- Avec `SAV_KNOWLEDGE_RELATED=on`, les questions de diagnostic viennent de la révision canonique approuvée qui correspond exactement à la version SAV active. Elles sont ajoutées aux données de la fiche transmises à l'agent.
- Les propositions et les modifications de `document.relatedCards` en revue Studio exigent `SAV_KNOWLEDGE_RELATED=on` et jusqu’à cinq identifiants d’articles SAV. Les révisions existantes restent lisibles. Une fiche retenue ouvre ses liens sur un seul niveau quand le besoin a un `need.search`. Les liens sont notés avec cette requête et son vecteur, y compris quand la fiche de départ vient du secours. Une fiche liée occupe une place libre dans le même budget si son score atteint 0,65.
- Avec `SAV_V2_SMART_DIAGNOSIS_SKILL=on`, la trace du tour enregistre le SHA-256 du texte versionné. Root rédige le texte à faire valider par Ugo. Son utilisation dans le prompt appartient au lot C.
