## Listes à étapes (le cas fréquent des réponses d'agent)

1. Première étape, suivie d'un bloc de code :

   ```bash
   pnpm run build:cli
   ```

2. Deuxième étape, avec un paragraphe de suite.

   Ce paragraphe appartient encore à l'étape 2.

3. Troisième étape
   - une sous-puce avec un bloc :

     ```ts
     const nested = true;
     ```

   - une autre sous-puce

Un lien par référence : [le ticket][t448].

[t448]: https://github.com/lcsmas/orchestra/issues/448

# Titre de niveau 1 avec `code` et un [lien](https://example.com)

Un paragraphe courant avec du **gras**, de l'*italique*, du ***gras italique***, du ~~barré~~, du `code en ligne`, un [lien nommé](https://github.com/lcsmas/orchestra/issues/448) et une URL nue https://github.com/lcsmas/orchestra/pull/923 dans la phrase.
Un simple retour à la ligne doit rester un retour à la ligne.

## Titre de niveau 2

### Titre de niveau 3

#### Titre de niveau 4

##### Titre de niveau 5

###### Titre de niveau 6

Du **gras contenant `du code` et un [lien](https://example.com)**, puis un `code contenant **des étoiles**` et un mot-très-long-sans-espace : aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.

- Puce simple
- Puce avec **titre en gras.**
  → Ligne d'explication avec `code` et [#940](https://github.com/lcsmas/orchestra/issues/940).
- Puce avec sous-liste
  - Niveau 2
    - Niveau 3 avec `code`
  - Retour au niveau 2
- Puce avec un bloc de code :
  ```ts
  const x: number = 1;
  ```

1. Premier point numéroté
2. Deuxième point
   1. Sous-point a
   2. Sous-point b
3. Troisième point avec une puce
   - dedans

10. Une liste qui commence à 10
11. Et continue

- [x] Tâche faite
- [ ] Tâche à faire
- [ ] Tâche avec `code`

- Liste « aérée »

- dont chaque puce est un paragraphe

- séparé par une ligne vide

> Une citation sur une ligne.

> Une citation longue avec du **gras**, du `code` et un [lien](https://example.com).
> Elle continue sur une deuxième ligne.
>
> > Et une citation imbriquée.

---

| Colonne gauche | Centrée | Droite | Avec `code` |
|:---|:---:|---:|---|
| texte | **gras** | 12 | `pnpm run test` |
| une cellule beaucoup plus longue que les autres pour voir le retour à la ligne | [lien](https://example.com) | 1 234,5 | ~~barré~~ |
| a | b | 3 | |

```bash
# un bloc bash
gh workflow run mutants.yml -f rigs="test:hostd test:bloc-html" && echo "une ligne très longue qui dépasse la largeur de la colonne pour vérifier le défilement horizontal du bloc de code sans casser la mise en page de la conversation"
```

```json
{ "name": "orchestra", "version": "0.5.449", "nested": { "ok": true, "n": [1, 2, 3] } }
```

```diff
- ancienne ligne
+ nouvelle ligne
```

```
un bloc sans langage
  avec indentation conservée
```

    un bloc indenté de quatre espaces

Une image : ![image large](/wide.svg)

Du HTML brut <b>non interprété</b> et <br> une entité &amp; un caractère échappé \*pas en italique\*.

Une note de bas de page[^1] et une deuxième[^note].

[^1]: Le texte de la première note.
[^note]: Le texte de la deuxième, avec `code`.

Un paragraphe final après tout le reste, pour vérifier la marge du bas.
