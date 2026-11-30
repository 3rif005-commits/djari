# Djari

Djari travaille sur vos fichiers (CSV, Excel) **sur votre ordinateur**. L'IA ne voit jamais vos données : seulement les noms des colonnes et leurs types.

## Installer et lancer Djari

**1. Installez Node.js** (une seule fois) : https://nodejs.org → bouton **LTS** → installez-le comme un programme normal.

**2. Téléchargez Djari** : sur cette page GitHub, bouton vert **Code** → **Download ZIP**, puis décompressez le dossier (clic droit → *Extraire tout* sous Windows).

**3. Lancez Djari** :
- **Windows** : double-cliquez sur **`start.bat`**.
- **Mac / Linux** : ouvrez un terminal dans le dossier et tapez `sh start.sh`.

La première fois, Djari :
- vous demande **la clé de l'IA** (collez-la puis Entrée ; ou Entrée seule pour l'utiliser sans IA) ;
- installe ce dont il a besoin (quelques minutes).

Ensuite Djari s'ouvre tout seul dans le navigateur, à l'adresse http://localhost:5174.
**Pour l'arrêter** : fermez la fenêtre noire (ou Ctrl+C). Pour le relancer : refaites l'étape 3.

## Où sont mes fichiers ?

Dans le dossier **`workspace`** à l'intérieur du dossier Djari. Quelques fichiers d'exemple y sont déjà, pour essayer.
Rien ne part sur Internet, sauf les questions posées à l'IA (sans vos données).

## L'IA

Les réglages sont dans le fichier **`.env`** du dossier Djari (créé au premier lancement) :

```
DJARI_MODEL_KEY=votre-clé
DJARI_MODEL_URL=https://app.ai-grid.io/v1
DJARI_MODEL=Qwen/Qwen3.8-27B
```

N'importe quel fournisseur compatible OpenAI convient : changez l'adresse et le nom du modèle. Relancez Djari après un changement.
**Ne partagez jamais ce fichier** : il contient votre clé.

## Problèmes fréquents

- **« Djari a besoin de Node.js »** : installez Node.js (étape 1), puis fermez et relancez `start.bat`.
- **« Le port 5174 est peut-être déjà utilisé »** : Djari tourne déjà dans une autre fenêtre ; utilisez-la, ou fermez-la.
- **L'IA dit que la clé est refusée** : corrigez `DJARI_MODEL_KEY` dans `.env`, puis relancez.

## Pour les développeurs

`npm install` puis `npm run dev` (app + serveur avec rechargement), `npm test` pour les tests.
