# netbox-room3d

Plugin NetBox : vue 3D des salles, placement des baies, goulottes, et calcul automatique des longueurs de câble.

- NetBox 4.7 ou plus récent (développé et essayé sur NetBox 4.7.6, netbox-docker 5.1.2).
- Interface en anglais et en français, selon la langue du compte NetBox.

## Aperçu

![Vue 3D d’une salle : baies, appareils colorés par rôle, goulottes, synthèse de la salle](docs/images/01-vue-3d.png)

| | |
|---|---|
| ![Baie sélectionnée : détail et élévation de face](docs/images/02-baie-elevation.png) | ![Couleurs par occupation des baies](docs/images/03-occupation.png) |
| Baie sélectionnée : détail, élévation de face, câbles | Couleurs selon l’occupation des baies |
| ![Placement des baies avec les cotes vers les murs et les voisines](docs/images/04-placement-cotes.png) | ![Modification d’une goulotte](docs/images/08-goulottes.png) |
| Placement des baies, cotes vers les murs et les voisines | Modification d’une goulotte à la souris |
| ![Lien de bout en bout mis en évidence](docs/images/05-lien-vue.png) | ![Tableau des liens de bout en bout](docs/images/06-liens-tableau.png) |
| Lien de bout en bout à travers deux panneaux de brassage | Liens : longueur du canal, panneaux, perte optique |

![Tableau des câbles : trajet, longueur à commander, longueur standard, longueur dans NetBox](docs/images/07-cables-tableau.png)

## Ce que fait le plugin

- **Salles** : la forme d'un emplacement NetBox (largeur, profondeur, hauteur, faux plancher, taille de dalle).
- **Placement des baies** : position et rotation de chaque baie dans la salle, à la souris dans la vue 3D
  (aimantation à la grille, détection des chevauchements, annulation, enregistrement en une fois) ou par formulaire.
- **Vue 3D** : baies à leur taille réelle, appareils à leur U colorés par rôle, vues perspective, dessus et face.
- **Goulottes** : tracé, élévation (négative sous un faux plancher), section, type, et ce qu'elles ont le droit
  de porter (tout, données seulement, courant fort seulement). Elles se dessinent et se modifient dans la vue.
- **Routage des câbles** : chaque câble NetBox entre deux baies de la salle part du milieu de la face de
  l'appareil, rejoint un coin de la baie (avant ou arrière, droite ou gauche, au choix par baie), monte ou
  descend jusqu'à la goulotte la plus proche, la suit, et redescend de la même façon. Entre baies voisines,
  il passe par le dessus des baies.
- **Longueurs** : trajet, longueur à commander (trajet + marge) et longueur standard au-dessus, écrites dans le
  champ longueur des câbles NetBox par le serveur, sans ouvrir la vue (voir ci-dessous), ou à la demande.
- **Contrôles** : remplissage des goulottes, séparation courant fort / données, câbles trop longs pour leur
  type, câbles plus courts que leur trajet.
- **Liens de bout en bout** : les chemins que NetBox trace d’un appareil à un autre à travers les panneaux de
  brassage, avec leur longueur totale, les panneaux traversés et les contrôles qui portent sur le lien entier.
- **Liste de commande** par type et longueur standard, avec export CSV.
- **API REST** sous `/api/plugins/room3d/`.

## Installation

Dans les deux cas, le plugin s'installe comme un paquet Python dans l'environnement de NetBox, puis s'active
dans la configuration.

### NetBox installé avec netbox-docker

Vérifié avec netbox-docker 5.1.2.

1. Récupérer le plugin dans le dossier de netbox-docker :

   ```
   cd netbox-docker
   git clone https://github.com/legcs/netbox-room3d.git plugins/netbox-room3d
   ```

2. Créer `Dockerfile-plugins` à côté de `docker-compose.yml` (adapter l'étiquette de l'image à votre version) :

   ```dockerfile
   FROM netboxcommunity/netbox:v4.7-5.1.2

   COPY ./plugins/netbox-room3d /opt/netbox-room3d
   RUN /usr/local/bin/uv pip install /opt/netbox-room3d

   COPY configuration/configuration.py /etc/netbox/config/configuration.py
   COPY configuration/plugins.py /etc/netbox/config/plugins.py
   RUN DEBUG="true" SECRET_KEY="dummydummydummydummydummydummydummydummydummydummydummy" \
       /opt/netbox/venv/bin/python /opt/netbox/netbox/manage.py collectstatic --no-input
   ```

3. Activer le plugin dans `configuration/plugins.py` :

   ```python
   PLUGINS = ["netbox_room3d"]

   PLUGINS_CONFIG = {
       "netbox_room3d": {},
   }
   ```

4. Faire utiliser cette image par les services, dans `docker-compose.override.yml` :

   ```yaml
   services:
     netbox:
       image: netbox:room3d
       pull_policy: never
       build:
         context: .
         dockerfile: Dockerfile-plugins
     netbox-worker:
       image: netbox:room3d
       pull_policy: never
   ```

5. Construire et démarrer. Les tables du plugin sont créées au démarrage :

   ```
   docker compose build --no-cache
   docker compose up -d
   ```

### NetBox installé classiquement (dans /opt/netbox)

Procédure habituelle des plugins NetBox ; elle n'a pas été essayée telle quelle pour ce plugin.

```
git clone https://github.com/legcs/netbox-room3d.git /opt/netbox-room3d
source /opt/netbox/venv/bin/activate
pip install /opt/netbox-room3d
echo "/opt/netbox-room3d" >> /opt/netbox/local_requirements.txt
```

Ajouter `"netbox_room3d"` à `PLUGINS` dans `/opt/netbox/netbox/netbox/configuration.py`, puis :

```
cd /opt/netbox/netbox
python3 manage.py migrate
python3 manage.py collectstatic --no-input
sudo systemctl restart netbox netbox-rq
```

### Après l'installation

- Un menu **Salles 3D** apparaît (Salles, Goulottes, Placements de baie).
- Les droits se donnent comme pour tout objet NetBox : `netbox_room3d | room`, `rack placement`, `cable tray`.
  L'écriture des longueurs demande le droit de modifier les câbles (`dcim | cable`).
- Pour une salle d'essai (un site, une salle, dix baies, des appareils, des goulottes, des câbles et deux liens
  à travers des panneaux de brassage) :

  ```
  python3 manage.py room3d_demo
  ```

### Mise à jour

Récupérer la nouvelle version (`git pull`), puis refaire l'étape de construction (netbox-docker) ou
`pip install`, `migrate`, `collectstatic` et le redémarrage (installation classique).

## Premiers pas

1. Ouvrir un emplacement NetBox et cliquer **Décrire la salle** : donner ses dimensions en millimètres.
2. Dans l'onglet **Vue 3D** de la salle, **Placer les baies** : cliquer une baie de la liste pour la poser,
   la glisser, la tourner (R), choisir d'où partent ses câbles, puis enregistrer. Les cotes jusqu'aux murs et
   aux baies voisines s'affichent pendant le déplacement.
3. **Dessiner une goulotte** : cliquer ses points au sol, puis donner son élévation et sa largeur.
4. L'onglet **Câbles** sous la vue donne les longueurs ; un clic sur une baie, un appareil ou une goulotte
   ne garde que les câbles concernés.

## L'interface de la vue 3D

- **Barre d'outils** : le mode (Consultation, Placer les baies, Modifier les goulottes, Dessiner une
  goulotte), les vues de caméra, les calques affichés, les couleurs (par rôle, par occupation des baies ou par
  statut), l'outil de mesure, les raccourcis clavier, le panneau latéral et le plein écran. Les réglages
  d'affichage sont gardés d'une visite à l'autre.
- **Panneau latéral** : sans sélection, la synthèse de la salle (baies, occupation, câbles routés, mètres à
  commander, goulottes), les points d'attention cliquables et la légende ; avec une sélection, son détail :
  élévation de face d'une baie, câbles d'un appareil, remplissage d'une goulotte, avec des actions (centrer,
  déplacer, modifier, ouvrir dans NetBox).
- **Dans la vue** : survol, clic pour sélectionner, double-clic pour centrer, barre d'état avec la position
  du pointeur au sol, outil de mesure accroché aux coins des baies, aux points des goulottes et aux murs.
- **Onglets sous la vue** : câbles (recherche, tri par colonne, état de chaque câble, filtres « Problèmes » et
  « À mettre à jour », survol d'une ligne montrant le câble dans la vue), goulottes, liste de commande, baies
  non placées.
- **Raccourcis** : `?` pour la liste ; `1` `2` `3` vues, `F` centrer, `L` `W` `T` `C` calques, `M` mesurer,
  `Échap` désélectionner.

## Liens de bout en bout

Un lien part d’une interface, passe par un ou plusieurs panneaux de brassage (port avant, port arrière, câble de
liaison) et arrive à une autre interface. Le plugin reprend le chemin tracé par NetBox et vérifie le lien
entier, ce que l’on ne peut pas faire câble par câble :

- **longueur totale** : la longueur de chaque câble dans NetBox, ou la longueur calculée à défaut, comparée à
  la limite du type de câble (`max_lengths`, 100 m pour un canal Ethernet cuivre) ;
- **connexions** d’un canal cuivre : au plus `max_copper_connections` panneaux traversés (4 par défaut) ;
- **perte optique** d’un canal fibre : atténuation de chaque fibre selon son type, plus une paire de
  connecteurs par panneau traversé (`connector_loss_db`, 0,75 dB), comparée au budget du type (`fibre_loss`,
  2,6 dB en OM3 et 2,9 dB en OM4 pour du 10GBASE-SR, 6,2 dB en monomode pour du 10GBASE-LR) ;
- **chemin interrompu** : un lien qui s’arrête sur un panneau sans atteindre d’appareil.

Les liens apparaissent dans l’onglet « Liens de bout en bout » (un clic met tous leurs câbles en évidence
dans la vue), dans le détail d’une baie ou d’un appareil, et dans les points d’attention.

## Longueurs tenues à jour par le serveur

Avec le réglage par défaut (`auto_lengths: "managed"`), le serveur écrit la longueur des câbles sans que
personne n'ouvre la vue 3D :

- un câble branché entre deux baies d'une salle reçoit sa longueur dès qu'il est enregistré (formulaire, import,
  API, script) ;
- quand une baie est placée ou déplacée, qu'un appareil change de baie ou de position, qu'une baie change de
  dimensions, ou qu'une goulotte est créée, modifiée ou supprimée, les longueurs de la salle sont recalculées ;
- seules changent les longueurs que le plugin a écrites lui-même, ou qui valaient la longueur calculée juste
  avant la modification. Une longueur saisie à la main, différente du calcul, n'est jamais touchée ;
- le calcul se fait une fois par salle et par transaction : un import de mille câbles ne coûte qu'un calcul ;
- il est confié au worker de NetBox (`netbox-rq`, le conteneur `netbox-worker` avec netbox-docker) : un
  enregistrement n'attend pas le calcul de la salle. La vue 3D indique « Longueurs en cours de mise à jour » et
  recharge les câbles une fois le calcul fini. Sans worker joignable, le calcul se fait dans la requête
  (`auto_lengths_background: False` pour toujours le faire ainsi).

Autres valeurs : `"missing"` remplit seulement les câbles sans longueur, `"off"` laisse les longueurs aux
boutons de la vue 3D.

Les longueurs sont écrites d'un bloc, sans enregistrement complet de chaque câble par NetBox (une longueur ne
change pas son trajet). Comme dans NetBox, celles écrites depuis une requête (bouton de la vue 3D, calcul sans
worker) apparaissent dans le journal des modifications de chaque câble, au nom de l'utilisateur ; celles du worker
ou de la commande `room3d_lengths` n'y apparaissent pas. Ces écritures ne déclenchent pas les règles
d'événements (webhooks, scripts).

Pour une installation existante, la commande suivante écrit les longueurs manquantes et prend en charge les
câbles dont la longueur est déjà la bonne ; `--dry-run` montre ce qu'elle ferait, `--room ID` la limite à une
salle, `--overwrite` remplace aussi les longueurs saisies à la main :

```
python3 manage.py room3d_lengths --dry-run
python3 manage.py room3d_lengths
```

### Grandes installations

Mesures sur une salle de 200 baies, 3 900 câbles dont 300 liens à travers des panneaux de brassage (`scripts/bench_large_room.py`, poste de développement) :

| Opération | Durée |
|---|---|
| Ouvrir la vue 3D (scène) | 0,06 s |
| Tableau des câbles (trajets, remplissage, commande) | 0,3 s (2,2 s au premier appel du processus) |
| Le même avec les liens de bout en bout | 1 s |
| Premier remplissage de toutes les longueurs | 1,9 s (2,5 s depuis la vue 3D, avec le journal) |
| Modification d'une baie, d'un appareil ou d'une goulotte : attente dans la requête | 0,3 s |
| Recalcul de la salle par le worker | 0,4 s |

Pour mettre en place une installation existante de plusieurs milliers de câbles : régler `auto_lengths: "off"`
le temps de décrire les salles et de placer les baies, lancer `room3d_lengths --room ID` salle par salle, puis
revenir à `"managed"`. Sinon, le premier placement d'une salle remplit d'un coup toutes les longueurs manquantes
(en arrière-plan avec le worker, dans la requête sans lui) : quelques secondes pour quelques milliers de câbles.

## Conventions

- L'origine d'une salle est un coin au niveau du sol. X suit la largeur, Y la profondeur. Vue de dessus,
  l'origine est en haut à gauche, X va vers la droite et Y vers le bas. Toutes les longueurs sont en millimètres.
- Une rotation de 0° met l'avant de la baie face au mur Y = 0 ; les angles tournent dans le sens horaire vu
  de dessus.
- La taille d'une baie vient de ses dimensions extérieures dans NetBox ; à défaut, des valeurs par défaut
  sont utilisées.

## Réglages

Tous facultatifs, dans `PLUGINS_CONFIG["netbox_room3d"]`. Longueurs en millimètres sauf mention contraire.

| Réglage | Défaut | Rôle |
|---|---|---|
| `default_rack_width`, `default_rack_depth` | 600, 1000 | Taille d'une baie sans dimensions extérieures |
| `default_rack_extra_height` | 150 | Ajouté à la hauteur des U quand la hauteur extérieure manque |
| `max_rack_to_tray` | 1500 | Distance maximale entre le coin de câblage d'une baie et une goulotte |
| `tray_junction_tolerance` | 200 | Distance sous laquelle deux goulottes sont reliées |
| `rack_to_rack`, `rack_to_rack_gap` | `True`, 50 | Passage d'une baie à sa voisine par le dessus |
| `rack_side_inset` | 40 | Retrait des câbles par rapport aux parois de la baie |
| `auto_lengths` | `"managed"` | Longueurs écrites par le serveur : `managed`, `missing` ou `off` (voir plus haut) |
| `auto_lengths_background` | `True` | Calcul des longueurs par le worker de NetBox plutôt que dans la requête |
| `slack_percent`, `termination_slack` | 10, 300 | Longueur à commander = trajet × (1 + %) + 2 × marge d'extrémité |
| `standard_lengths` | 0,5 à 100 m | Longueurs de câble disponibles à l'achat, en mètres |
| `max_fill_percent` | 40 | Part de la section d'une goulotte que les câbles peuvent occuper |
| `cable_diameters`, `default_cable_diameter` | par type, 6 | Diamètre des câbles selon leur type NetBox |
| `max_lengths` | par type | Longueur maximale selon le type de câble, en mètres (câble seul et lien entier) |
| `connector_loss_db` | 0,75 | Perte d’une paire de connecteurs, par panneau traversé, en dB |
| `fibre_loss` | par type | Fibre : [atténuation en dB/km, perte maximale du canal en dB] |
| `max_copper_connections` | 4 | Panneaux traversés au plus par un canal cuivre |

## Limites connues

- Une salle à la fois : un câble dont une extrémité est hors de la salle n'est pas routé.
- Pour un câble à plusieurs terminaisons, seule la première de chaque côté est prise en compte.
- Les limites de longueur de la fibre ne tiennent pas compte du débit des interfaces.

## Développement

Avec netbox-docker, monter le paquet directement dans les conteneurs (`docker-compose.override.yml`), ce qui
évite de reconstruire l'image à chaque modification :

```yaml
services:
  netbox:
    volumes: &room3d
      - ../netbox-room3d/netbox_room3d:/opt/netbox/netbox/netbox_room3d
      - ../netbox-room3d/netbox_room3d/static/netbox_room3d:/opt/netbox/netbox/static/netbox_room3d:ro
  netbox-worker:
    volumes: *room3d
```

- Code Python ou gabarit modifié : `docker compose restart netbox netbox-worker`. Le script de la vue 3D est
  repris au rechargement de la page.
- Nouvelle migration (PowerShell) :

  ```
  docker compose run --rm -T --no-deps -e DEVELOPER=true --entrypoint /opt/netbox/venv/bin/python netbox /opt/netbox/netbox/manage.py makemigrations netbox_room3d
  ```

- Contrôles du serveur, sur la salle de démonstration, dans une transaction annulée ; `check_auto_lengths.py`
  enregistre vraiment puis remet tout en état, car le calcul ne part qu’à la validation (PowerShell, depuis le
  dossier de netbox-docker) :

  ```
  cmd /c "docker compose exec -T netbox /opt/netbox/venv/bin/python /opt/netbox/netbox/manage.py shell < ../netbox-room3d/scripts/check_layout.py"
  cmd /c "docker compose exec -T netbox /opt/netbox/venv/bin/python /opt/netbox/netbox/manage.py shell < ../netbox-room3d/scripts/check_routing.py"
  cmd /c "docker compose exec -T netbox /opt/netbox/venv/bin/python /opt/netbox/netbox/manage.py shell < ../netbox-room3d/scripts/check_auto_lengths.py"
  cmd /c "docker compose exec -T netbox /opt/netbox/venv/bin/python /opt/netbox/netbox/manage.py shell < ../netbox-room3d/scripts/check_links.py"
  ```

- Mesure des performances sur une grande salle construite puis annulée (tailles par `BENCH_ROWS`,
  `BENCH_PER_ROW`, `BENCH_CABLES`, `BENCH_LINKS` ; plusieurs minutes) :

  ```
  cmd /c "docker compose exec -T -e BENCH_CABLES=3000 netbox /opt/netbox/venv/bin/python /opt/netbox/netbox/manage.py shell < ../netbox-room3d/scripts/bench_large_room.py"
  ```

### Traductions

Les textes sont en anglais dans le code ; la traduction française est dans
`netbox_room3d/locale/fr/LC_MESSAGES/django.po`. Après avoir changé un texte (Python, gabarit, ou `t('...')`
dans le script) ou sa traduction :

```
node tools/i18n.mjs
```

L'outil signale les textes sans traduction, réécrit `js_strings.py` (les textes du script, traduits par le
serveur et remis à la page) et compile `django.mo`, sans avoir besoin de gettext. Redémarrer ensuite le
conteneur `netbox`. Pour un même texte anglais, la traduction de NetBox l'emporte sur celle du plugin : donner
au texte une formulation propre au plugin quand celle de NetBox ne convient pas.

## Composants tiers

Three.js 0.171 (licence MIT) est embarqué dans `netbox_room3d/static/netbox_room3d/vendor/`, avec sa licence.

## Licence

Apache 2.0, voir le fichier [LICENSE](LICENSE). Three.js, embarqué, est sous licence MIT.
