# Données et confidentialité de l’extension

Ce document sert de référence technique pour la fiche Chrome Web Store et la politique publique. La politique publique liée depuis l’extension est : <https://www.limova.ai/legal/politique-de-confidentialite>.

## Traitement IA soumis au consentement

Le panneau s’ouvre sans fenêtre de consentement. Un accord est demandé uniquement lorsque l’utilisateur déclenche sa première action IA : envoi d’un message, analyse de page ou démarrage vocal. Si l’utilisateur refuse, aucun contexte de page, message ou audio n’est envoyé aux prestataires IA.

Après accord, Charly peut envoyer à Google Gemini pour le texte, ou à OpenAI GPT Live et son backend délégué pour la voix :

- le titre et le chemin de la page Limova, sans query string ni fragment ;
- les libellés, rôles, états visibles et positions approximatives des éléments DOM ;
- l’état rempli/vide des champs, jamais leur valeur ;
- les erreurs et avertissements techniques après suppression des jetons, secrets, emails, téléphones et paramètres d’URL ;
- les métadonnées réseau récentes (type, durée, statut et chemin généralisé pour Limova ; origine seule pour un tiers), sans corps ni headers ;
- le message, un résumé compacté, jusqu’aux 24 événements récents utiles et les souvenirs personnels pertinents lorsque la personnalisation est active ; le fallback transitoire borne encore l’historique visible à 200 messages ;
- une capture masquée de la zone visible, uniquement sur demande ou après une cible introuvable, ambiguë ou un résultat inattendu ;
- l’audio, uniquement pendant une session vocale explicitement démarrée.

L’extension n’envoie jamais de mot de passe, clé API, valeur de formulaire ni enregistrement audio persistant. Une capture éventuelle est préparée hors écran, masque les champs, ne modifie pas la page et n’existe que pendant l’invocation IA. Elle n’est enregistrée ni dans Neon, ni dans Chrome, ni dans les logs. Le flux vocal reste en mémoire et s’arrête à la fermeture du panneau ou sur action de l’utilisateur.

## Actions sur la page

Le modèle ne peut fournir que l’identifiant numérique d’un élément cartographié localement. Aucun sélecteur, script, clic par coordonnées ni URL distant n’est exécuté. L’envoi d’un message nécessite une demande explicite associée au bouton exact. Le membre choisit dans le panneau « Demander une approbation », « Approuver pour moi » (par défaut) ou « Accès complet ». Le niveau est conservé localement et communiqué à la session IA pour adapter son comportement. Selon ce niveau et le risque, une action attend un accord dans le panneau ou à la voix avant de poursuivre ; une cible ambiguë entraîne une nouvelle observation puis une clarification. Les approbations en attente restent en mémoire, expirent après cinq minutes et sont annulées si la consigne change ou si la session s’arrête. Charly vérifie à nouveau la page avant d’exécuter une action approuvée.

## Limova dans Chrome (DEL-2348, pas encore livré)

**Pas encore livré.** Ce produit n’existe que dans les versions de test de l’extension (`limovaProduct` dans `src/team/build-config.js` : version locale, version de préproduction et tests de bout en bout). La version publiée ne le contient pas : son manifeste reste celui de Charly (aucune permission, aucune origine ni page accessible ajoutée), son panneau ne charge pas l’entrée de menu, et le validateur du paquet refuse toute version qui le contient sans `--local` ou `--test-build`. Cette section sera relue avant la première publication qui l’active.

Ce traitement n’a lieu que si la personne choisit « Connecter Limova à Chrome » dans le menu de Charly, puis approuve l’appareil sur le site de Limova (`new.limova.ai`). Il s’arrête avec « Déconnecter Limova de Chrome » (après confirmation), qui révoque le jeton sur le serveur, ou quand Limova révoque l’appareil. Charly ne change pas : ses données, sa session et son compte ne sont jamais envoyés à ce produit, et inversement.

Destinataire : l’API Limova (`api.new.limova.ai`, ou `api.staging.new.limova.ai` dans une version de préproduction, en `https` et `wss`), uniquement en réponse à une demande de l’agent Limova, et uniquement pour les onglets du groupe « Limova » (ou l’onglet courant de la personne, ajouté au groupe quand l’agent le demande, après son accord dans la fenêtre décrite plus bas, sauf à « Accès complet ») :

- le titre, l’origine et le chemin de l’onglet (jamais la query string ni le fragment), l’adresse `https` de son icône ;
- le texte visible de la page (au plus 20 000 caractères en tout, cadres compris), sans le texte saisi dans les zones de saisie ;
- la carte des éléments interactifs : rôle, nom visible, libellé, texte d’aide et texte voisin, état `empty` / `filled` / `sensitive`, libellé de l’option choisie d’une liste, case cochée ou non, nombre de fichiers d’un champ de fichier ; jamais la valeur d’un champ ni le nom d’un fichier choisi ;
- le contenu des cadres visibles de la page, au plus 20 cadres sur 5 niveaux, lu de la même façon ; un cadre sur LinkedIn ou sur Limova est seulement nommé par son origine, jamais lu ;
- les textes cachés qui ressemblent à des consignes adressées à un assistant (pour la protection contre l’injection de consignes) ;
- une capture JPEG de la zone visible, avec tous les champs masqués, uniquement quand l’agent la demande ;
- le nombre d’autres onglets ouverts, et ce que la page affiche après une action (alertes et messages de statut, au plus 5 lignes) ;
- pour un fichier qu’une action de l’agent a téléchargé : son nom (sans le chemin), sa taille et son état (en cours, terminé, interrompu), 5 fichiers au plus, jamais son contenu.

Jamais envoyé : les valeurs des champs (seule exception : après le choix d’un jour dans un calendrier, la date que le champ de date affiche, renvoyée dans `value_after` pour vérifier qu’elle est prise ; jamais un champ sensible), les mots de passe, numéros de carte et codes (l’extension refuse de les saisir), les cookies, les onglets hors du groupe. Un fichier que l’agent dépose dans un champ de fichier vient du serveur, jamais du disque, et n’est ni stocké ni renvoyé.

**Le pointeur.** Avant chaque action, un pointeur aux couleurs de Limova glisse jusqu’à l’élément et l’entoure. Il est dessiné dans la page (calque fermé qui ne prend aucun clic), n’apparaît jamais sur un champ de mot de passe, de carte ou de code, ni dans une capture envoyée au serveur, et disparaît dès « Tout arrêter ». Il n’envoie rien.

**L’accord sur l’appareil.** Selon le niveau choisi par la personne dans Limova (« Demander une approbation », « Approuver pour moi », « Accès complet ») et le risque de l’action, l’extension affiche sa propre petite fenêtre (jamais un élément de la page) qui décrit l’action avant de la faire : le site, toutes les étapes, et le texte entier qui sera saisi (dans un cadre qui défile ; les noms des éléments sont coupés à 120 caractères). Pour un onglet demandé, elle nomme son site, et seul cet onglet est ajouté s’il est encore sur la même page. La fenêtre demande aussi chaque fois que l’API Limova le réclame (`needs_approval`), par exemple avant d’ouvrir une page ou d’en changer après une page qui contenait des instructions cachées ; l’API Limova ne le réclame jamais en « Accès complet », où rien ne demande donc, envoyer, supprimer et publier compris. Un paiement ou un achat est toujours refusé, à tous les niveaux : Limova ne paie rien pour l’instant. Une nouvelle connexion demande avant chaque action tant que Limova n’a pas envoyé le niveau de la personne. Un niveau plus élevé choisi dans Limova ne s’applique qu’après « Confirmer » dans cette fenêtre ; « Annuler » le refuse. La réponse (« Autoriser », « Refuser » ou sans réponse) est envoyée au serveur ; le contenu de la fenêtre reste en mémoire et disparaît après la réponse.

**Le bandeau de Charly.** Tant que Limova agit, que la personne a pris la main ou que Limova est en pause, un bandeau du panneau le dit, avec « Prendre la main », « Rendre la main », « Tout arrêter » et « Reprendre ».

Conservé dans Chrome : dans `chrome.storage.local`, le jeton d’appareil `lmd_…`, l’identifiant d’appareil, un identifiant de machine aléatoire, le nom affiché (« Chrome · macOS »), l’environnement, le niveau et la pause ; dans `chrome.storage.session` (effacé à la fermeture de Chrome), le vérificateur PKCE et le `state` d’un appairage en cours, l’identifiant du groupe d’onglets, de la fenêtre de l’agent et des onglets qu’il a ouverts, et l’attente imposée par le serveur avant une reconnexion. L’adresse e-mail du compte reste en mémoire. Aucune capture, aucun texte de page ni aucune valeur de champ n’est écrit dans `chrome.storage` ni dans les journaux.

Permissions des versions de test seulement : `tabGroups` crée et nomme le groupe d’onglets « Limova », seul endroit où l’agent agit ; `alarms` reconnecte la connexion chaque minute après un redémarrage du service worker ; `downloads` signale à l’agent le nom, la taille et l’état d’un fichier que son action vient de télécharger (décidé le 29/11/2026), sans jamais lire le fichier ni l’historique des téléchargements ; `debugger` envoie les clics et la frappe de l’agent comme ceux d’une personne (décidé le 30/11/2026, pour que les sites ne prennent pas l’agent pour un robot), attaché seulement à l’onglet de l’agent pendant une action, avec la barre de Chrome « … a commencé à déboguer ce navigateur » visible pendant ce temps, sans lire d’autre onglet ni le trafic réseau ; Chrome 116 au minimum (le service worker reste actif tant que la connexion échange des messages).

## Cookies et statistiques d’utilisation

L’extension ne lit, n’écrit et ne demande aucun cookie.

Charly mesure l’utilisation du produit avec PostHog (hébergement UE, projet « Chrome Extension », adresses IP anonymisées). Les événements transitent par le proxy Limova, qui applique une liste blanche de noms et de propriétés avant l’envoi ; la clé PostHog reste côté serveur et aucune librairie tierce n’est chargée dans l’extension.

- **Collecté** : nom de l’événement (ouverture du panneau, message envoyé, réponse reçue, session vocale démarrée/terminée, action exécutée, étape d’onboarding, clic sur un lien Webinaire/Academy, installation/désinstallation…), compteurs, durées, codes d’erreur techniques, chemin de page généralisé (sans identifiants, query string ni fragment), domaine d’un lien cliqué, version de l’extension et de Chrome, langue, pays déduit de l’IP.
- **Identité** : un identifiant d’installation aléatoire avant connexion. Après la connexion OTP, les événements sont rattachés au compte Limova (identifiant opaque) et l’email, son domaine, le prénom et le nom figurent sur le profil PostHog. L’identifiant d’installation est renouvelé à la déconnexion.
- **Jamais collecté** : texte des messages, réponses de Charly, transcriptions, audio, contenu ou DOM des pages, valeurs de formulaire, URL complètes, captures.
- **Opposition** : le menu « Statistiques d’utilisation » désactive immédiatement l’envoi côté extension et ajoute l’en-tête `X-Charly-Analytics: off` aux requêtes du proxy, qui cesse aussi les événements serveur. Pour les versions antérieures à 2.2.53, le support ajoute l’email à `POSTHOG_BLOCKED_SUBS`.

Les journaux techniques restent locaux dans `chrome.storage.session` jusqu’à la fermeture de la session Chrome. Ils excluent les conversations, réponses IA, transcriptions, audio, valeurs de formulaire, corps réseau et identifiants. Ils ne quittent l’appareil que si l’utilisateur choisit explicitement de les télécharger puis de les transmettre au support.

Le bouton « Vérifier Charly » contacte uniquement le endpoint public `/healthz` du proxy, sans authentification ni donnée utilisateur, afin de confirmer sa disponibilité.

## Checklist Chrome Web Store

- Déclarer « website content », « user activity » et « personally identifiable information » (email rattaché aux statistiques d’utilisation) selon les catégories exactes du formulaire CWS.
- Mentionner PostHog (UE) comme sous-traitant des statistiques d’utilisation dans la politique publique.
- Décrire Google Gemini et OpenAI comme prestataires de traitement et aligner la politique publique sur les flux ci-dessus.
- Cocher l’engagement Limited Use et ne pas utiliser les données pour la publicité ou le scoring.
- Fournir une justification distincte pour `storage`, `scripting`, `webNavigation`, `sidePanel` et les deux hôtes déclarés (application Limova et proxy IA). L’extension ne demande pas la permission sensible `tabs` ; l’authentification est appelée dans le contexte isolé de la page Limova.
- Vérifier la suppression/rétention dans les contrats et journaux du proxy avant publication.
- Avant la première publication qui active « Limova » (DEL-2348, pas encore livré) : mentionner l’API Limova (`api.new.limova.ai`) comme destinataire des données de page de ce produit, uniquement après sa connexion explicite, justifier `tabGroups`, `alarms`, `downloads` (signaler à l’agent le nom, la taille et l’état d’un fichier que son action a téléchargé, jamais son contenu) et `debugger` (les actions de l’agent comme celles d’une personne, sur son seul onglet, barre de Chrome visible), et décrire la fenêtre d’accord de l’appareil.
