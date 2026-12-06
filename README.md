# @efficimo/cache

Cache navigateur persistant sur IndexedDB : expiration par valeur, opérations atomiques, zéro
dépendance. Environ 1 Ko minifié et gzippé.

- Les valeurs survivent au rechargement de la page.
- Chaque valeur a sa date d'expiration. Une valeur périmée est supprimée au moment où on la lit.
- Les valeurs sont stockées par clonage structuré (`Date`, `Map`, `Blob`, `ArrayBuffer`…), sans JSON.
- `getOrSet` ne calcule une valeur qu'une fois, y compris entre onglets, grâce à Web Locks.

## Installation

```sh
npm install @efficimo/cache
```

Le paquet est publié en ESM et en CommonJS, avec ses types.

## Usage

```ts
import { createCache } from "@efficimo/cache";

const cache = createCache({ namespace: "users", defaultTtl: 60_000 });

await cache.set("42", { name: "Ada" }, { ttl: 5 * 60_000 });
await cache.get<{ name: string }>("42"); // { name: "Ada" }, ou undefined si absent ou périmé

const user = await cache.getOrSet("43", () => fetch("/api/users/43").then((r) => r.json()));

await cache.delete("42");
await cache.clear(); // vide l'espace de noms "users" seulement
```

## API

`createCache(options?)` accepte les options suivantes, toutes facultatives :

| Option       | Défaut                 | Rôle                                                                       |
| ------------ | ---------------------- | -------------------------------------------------------------------------- |
| `name`       | `"cache"`              | nom de la base IndexedDB                                                   |
| `namespace`  | `"default"`            | isole les clés ; `clear()` ne touche que lui                               |
| `defaultTtl` | aucun                  | TTL en ms quand `set` n'en donne pas ; sans TTL, la valeur n'expire jamais |
| `now`        | `Date.now`             | horloge, utile aux tests                                                   |
| `indexedDB`  | `globalThis.indexedDB` | fabrique IndexedDB                                                         |
| `locks`      | `navigator.locks`      | verrou entre onglets pour `getOrSet` ; `null` le désactive                 |
| `pruneEvery` | `50`                   | lance une purge à l'inactivité toutes les N écritures ; `0` la désactive   |

| Méthode                            | Effet                                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------- |
| `get(key)`                         | la valeur, ou `undefined` si elle est absente ou périmée (l'entrée périmée est alors supprimée)   |
| `set(key, value, { ttl? })`        | écrit la valeur ; `ttl` est en ms et doit être positif                                            |
| `delete(key)`                      | supprime la clé                                                                                   |
| `clear()`                          | supprime toutes les clés de l'espace de noms                                                      |
| `getOrSet(key, compute, { ttl? })` | renvoie la valeur en cache, sinon appelle `compute` une seule fois et stocke son résultat         |
| `prune({ limit = 100 })`           | supprime jusqu'à `limit` entrées périmées, tous espaces de noms confondus, et renvoie leur nombre |
| `close()`                          | ferme la connexion ; l'opération suivante la rouvre                                               |

## Fonctionnement

- **Stockage.** Un seul object store, de clé `[namespace, key]`, avec un index sur `expiresAt`.
- **Lecture.** `get` lit dans une transaction `readonly`, pour que les lectures restent parallèles.
  Si l'entrée est périmée, une transaction `readwrite` la relit et ne la supprime que si elle est
  toujours périmée : un `set` concurrent n'est jamais effacé.
- **Purge.** Une entrée jamais relue reste en base jusqu'à la purge. `prune()` tourne une fois à
  l'ouverture de la base, puis toutes les `pruneEvery` écritures, quand le navigateur est inactif
  (`requestIdleCallback`, au plus 5 s d'attente ; `setTimeout` là où il manque, comme sur Safari).
  Une seule purge est en attente à la fois. Elle parcourt l'index `expiresAt` et s'arrête à `limit`
  entrées, pour ne jamais tenir la base longtemps : 100 suppressions possibles pour 50 écritures,
  la purge suit donc le rythme des écritures. Il n'y a pas de minuterie : une page qui n'écrit
  pas ne fait pas grossir la base. Vous pouvez aussi appeler `prune()` vous-même.
- **`getOrSet`.** Les appels simultanés dans un même onglet partagent une seule promesse. Entre
  onglets, un verrou Web Locks par clé sérialise le calcul : l'onglet qui obtient le verrou en
  second relit le cache avant de calculer. Sans Web Locks, seule la déduplication dans l'onglet
  s'applique. Un échec du stockage (quota dépassé, IndexedDB indisponible, valeur non clonable)
  compte comme un défaut de cache : `getOrSet` renvoie quand même la valeur calculée, sans la
  stocker. Si `compute` renvoie `undefined`, la valeur est renvoyée telle quelle et n'est pas
  mise en cache. Seuls `get`, `set`, `delete`, `clear` et `prune` rejettent leur promesse en cas
  d'échec du stockage.

## Limites

- `undefined` ne peut pas être stocké : `get` s'en sert pour signaler une absence. `null` est accepté.
- Les valeurs doivent être clonables : pas de fonctions, et une instance de classe perd son prototype.
- Si IndexedDB n'est pas disponible, les opérations rejettent leur promesse, sauf `getOrSet`, qui
  appelle alors `compute` à chaque fois.
- Un `compute` qui ne se termine jamais garde le verrou de sa clé : les autres onglets attendent
  indéfiniment sur cette clé.

## Développement

```sh
npm install
npm test          # vitest + fake-indexeddb
npm run typecheck
npm run lint
npm run build     # dist/esm + dist/cjs
```
