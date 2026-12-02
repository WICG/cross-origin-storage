<!--
  Copyright 2026 Google LLC
  SPDX-License-Identifier: Apache-2.0
-->

# [Self-Review Questionnaire: Societal Impact](https://www.w3.org/TR/societal-impact-questionnaire/)

This self-review covers the Cross-Origin Storage (COS) [explainer](README.md), [specification](https://wicg.github.io/cross-origin-storage/), and the companion [Public Hash List (PHL)](public-hash-list/phl-explainer.md). The [security and privacy questionnaire](security-privacy-questionnaire.md) and the [privacy analysis](privacy.md) cover the privacy questions in depth, so the answers below link to them.

## Measuring impact

COS is designed so that its effects can be counted in aggregate, without collecting data about individual people:

- **Bytes not downloaded.** A resource served from COS through one of the host integrations appears in [Resource Timing](README.md#resource-timing) with `deliveryType` set to `"cross-origin-storage"`, `transferSize` of `0`, and `encodedBodySize` set to the stored size ([w3c/resource-timing#439](https://github.com/w3c/resource-timing/issues/439)). Sites and real-user monitoring providers can count hits and bytes saved with the tools they already use.
- **Developer adoption.** The [COS extension](https://chromewebstore.google.com/detail/cross-origin-storage/denpnpcgjgikjpoglpjefakmdcbmlgih) polyfills the API on every page, and early integrations exist in Transformers.js, wllama, Flutter, Apache TVM, MLC WebLLM, Emscripten, and the [Vite](https://github.com/tomayac/vite-plugin-cross-origin-storage) and [Nuxt](https://github.com/danielroe/cross-origin-storage) build plugins. A [survey of these call sites](https://github.com/WICG/cross-origin-storage/issues/61) already changed the API shape once.
- **PHL composition.** The [source overlap page](https://wicg.github.io/cross-origin-storage/public-hash-list/implementation/) is regenerated with every weekly build and shows what the list holds and which sources vouch for each hash.

The parameters most likely to need adjusting are deliberately left to user agents or to PHL governance, so they can change without a specification change: the size of the [cross-site lookup budget](README.md#cross-site-lookup-budget) (on the order of 8 to 16 lookups per week), the storage and write limits, the HTTP Archive k-anonymity threshold (100 sites), and the model-hub download threshold (10,000 downloads in 30 days). If hit rates stay low because these are too strict, they can be relaxed. If an attack from the [privacy analysis](privacy.md) proves practical, they can be tightened. A PHL entry that turns out to reveal something about the people who hold it has an [emergency removal](public-hash-list/phl-explainer.md#change-process) path, and a user agent can drop any entry from its own copy at any time.

## 01. What kinds of activities do you anticipate your specification becoming a critical part of?

The [use cases](README.md#use-cases) are on-device AI inference with large models, web apps built on large Wasm modules (such as Flutter's CanvasKit), popular JavaScript libraries and frameworks, web games built on engines like Godot or Unity, and large web fonts. On-device AI is the most consequential: a multi-gigabyte model that every site must download separately is impractical on slow or metered connections, so COS can decide whether a local model is usable at all.

COS is a progressive enhancement. Every refusal, whatever its cause, is a `NotFoundError` identical to a miss, and the fallback is always a network fetch. If COS becomes unavailable (a user agent that does not implement it, a Permissions Policy that disables it, eviction, or Incognito mode), every feature built on it keeps working. The user pays with the download, the time, and the duplicate storage that COS would have saved. For gigabyte-scale models, that cost can still be large enough to put a feature out of reach on a constrained connection.

## 02. What kinds of activities could your specification become a part of that you are not designing for?

- **Cross-site tracking.** A shared cache can act as a supercookie, a fingerprinting surface, or a history-sniffing oracle. The [privacy analysis](privacy.md) works through fourteen concrete attacks, and the mitigations listed in the [explainer](README.md#mitigations) bound each one.
- **Evading content blockers.** A COS hit skips the network, which is where ad blockers and enterprise filters act today. The [extension integration points explainer](extensions/extensions-explainer.md) proposes, and a Chromium prototype implements, a hook that checks every COS lookup against `declarativeNetRequest` before COS is consulted, with rules that match on the file's hash.
- **Sharing between extensions.** COS could replace the legacy Shared Modules mechanism for browser extensions. The open questions are recorded in the [extension integration points explainer](extensions/extensions-explainer.md#1-replacing-shared-modules).
- **Sharing compiled artifacts.** Compiled Wasm modules, GPU pipelines, and WebNN graphs derived from COS files could be reused across sites. The explainer scopes this under [derived artifacts](README.md#derived-artifacts) and charges any reuse that could carry page-chosen data to the lookup budget.
- **Users seeding files themselves.** The specification anticipates a settings UI where users [add files they already have on disk](https://wicg.github.io/cross-origin-storage/#manually-added-entries), such as a model they downloaded independently.

Feedback has come from developers of AI runtimes, the Web Machine Learning Working Group, and browser extension engineers. Content-blocker authors, CDN operators, and accessibility practitioners are groups whose input would still be valuable.

## 03. Have you considered whether your use cases are sufficiently diverse?

The five use cases span different resource types, sizes, and developer communities, and the API deliberately avoids special-casing AI models (see [Solving the problem only for AI models](README.md#solving-the-problem-only-for-ai-models)). Implementation plans for [Chromium, Firefox, WebKit, Ladybird, and Servo](browsers/) test the design against different engine architectures.

The PHL is where bias is most likely to enter. Most of its curated sources are large CDNs and services operated by a small number of companies, and its AI section currently draws on one model hub, Hugging Face. Resources popular in regional ecosystems, served from regional CDNs, or used by communities with smaller download counts may fall below the thresholds, so users of those resources would see fewer benefits. Two sources partly correct for this: the HTTP Archive source admits any file found on at least 100 distinct sites regardless of who serves it, and Google Fonts covers every Unicode subset of every family in its catalog, including non-Latin scripts. Anyone can propose a [manual addition](public-hash-list/phl-explainer.md#manual-additions) or a new source, and the PHL explainer names further CDNs and font providers as next steps.

## 04. What risks do you see in features of your specification being misused, or used differently from how you intended?

Malicious misuse:

- **Tracking and inference.** Probing for files to identify a device, infer visited sites, or assign users to cohorts. The [privacy analysis](privacy.md#attacks) lists the attacks, and each has a coverage table showing how far every mitigation reaches.
- **Cache flooding.** Filling the cache to evict other sites' files and start from a known state. A per-origin storage limit and a write limit per top-level site bound it.
- **Exfiltration after a compromise.** Injected script could write a page's data into an entry readable by an attacker's origin, without any network request at the time. The [`Cross-Origin-Storage-Allow-Origin`](README.md#the-cross-origin-storage-allow-origin-header) header limits any `origins` list to origins the server authorized.
- **Malware distribution.** Every file is verified against its hash on write, so a reader gets exactly the bytes it asked for. User agents can additionally check hashes against Safe Browsing or malware databases before storing a file.

Accidental misuse:

- **Leaking state by accident.** A site that stores a file only for signed-in users discloses that state. User agents warn in the console when a write exposes more or shares less than intended (see [Developer guidance](README.md#developer-guidance)).
- **Treating a miss as proof of absence.** A `NotFoundError` can result from scoping, the PHL, the user activation gate, the budget, or GREASE'ing. The explainer instructs developers to always fall back to the network.

The broader threat model differs from most storage APIs because the cache is shared across sites by design. The design accepts that and routes every lookup through one explicit API, so the user agent can count, delay, or decline each one (see [More tractable than classic fingerprinting](privacy.md#more-tractable-than-classic-fingerprinting)).

## 05. Can people choose not to use features of your specification?

**Users** can inspect stored files and the origins that accessed them, delete individual files, and clear COS through the user agent's settings UI (see [Eviction](README.md#eviction)). Clearing a site's data removes that site's usage information from every file and resets its lookup budget and write limit. User agents may disable COS entirely or report every file as absent, and a page cannot tell that apart from an empty cache. Privacy and content-blocking extensions get APIs to list, remove, and block entries (see the [extension integration points explainer](extensions/extensions-explainer.md)). Opting out costs the user the saved downloads and nothing else.

**Sites** can switch COS off for a page and every frame it embeds with `Permissions-Policy: cross-origin-storage=()`. Cross-origin iframes cannot use COS unless the embedding page opts them in.

**Developers** choose what to share. Files are readable only by same-site origins by default, and global sharing (`origins: '*'`) is an explicit opt-in.

COS shows no permission prompt. A prompt was [considered and discarded](privacy.md#mitigation-6-m6-permission-prompts): the decision it asks for has no visible effect, users cannot verify what was read afterwards, and per-origin prompts would add to permission fatigue. The privacy guarantees rest on mitigations that hold whatever a user clicks.

COS creates no lock-in. Files are identified by an open hash algorithm named in the request, so the same bytes from any CDN or build are the same entry, and the PHL is published under Apache-2.0.

## 06. What groups of people are excluded from using features of your specification?

- **Users of user agents that do not implement COS** download files as they do today.
- **Users in Private Browsing or Incognito mode** do not see files stored in regular sessions.
- **Users with little free storage** may see files evicted sooner. COS stores one copy of a file however many sites use it, which reduces storage use for everyone who uses the same file on more than one site.
- **Developers on hosts that cannot set response headers**, such as GitHub Pages, cannot send the `Cross-Origin-Storage-Allow-Origin` header directly, which the `origins` list form requires. A service worker can add it ([cos-serviceworker](https://github.com/tomayac/cos-serviceworker) does this). Same-site and global sharing need no header.
- **Service workers** cannot use COS, because a service worker serves many clients whose Permissions Policies need not agree (see [Workers and origin inheritance](README.md#workers-and-origin-inheritance)).
- **Authors of new or niche resources** cannot share them with every origin until the resource is widespread enough to join the PHL. This exclusion is deliberate: a rare file in the global scope would reveal which sites its holder visited. Same-site and list sharing remain available to them without the PHL.

COS adds no user-facing UI to web pages, so it introduces no new accessibility barriers there. The settings UI that user agents provide for inspecting and deleting files should meet the same accessibility standards as the rest of their settings.

## 07. What effect may features of your specification have on marginalized groups?

The largest benefit goes to people on slow, expensive, or metered connections and on low-storage devices, which disproportionately includes people in lower-income regions and rural areas. Avoiding repeated multi-gigabyte downloads can make on-device AI usable for them, and on-device inference keeps their data off third-party servers.

The largest risk is [attribute inference](privacy.md#attack-3-a3-attribute-inference). Files carry meaning: a font subset implies a reading language, and a model distributed by a mental health or addiction support app implies a sensitive condition. If such a file were readable by every origin, a probe could assign a user to a group that may face discrimination. Several mitigations target this:

- Files are readable only by same-site origins by default, so a support site's files stay invisible to other sites unless it opts in.
- The global scope is gated by the PHL, which admits a file only once it is widespread. The HTTP Archive source counts sites by registrable domain, so a font found only on `$city.$vulnerable-group.example` pages for a hundred cities counts as one site and stays off the list.
- The lookup budget caps how many files any site can probe.

One risk remains: the PHL's AI section admits models on hub download counts, and a niche model (for example, one for a minority language or a specific health condition) may be held by few devices. One lookup for it can point to one person. Public review of every list change, the option for user agents to omit that section, and emergency removals keep this in check (see [Remaining risks](README.md#remaining-risks)). Reviewers with expertise in vulnerable communities would strengthen the PHL's review process.

Uneven PHL coverage (see [question 03](#03-have-you-considered-whether-your-use-cases-are-sufficiently-diverse)) could also leave communities whose resources fall below the thresholds with fewer performance benefits.

## 08. How might features of your specification affect individuals' psychological well-being, including stress, social interactions, or susceptibility to compulsive use?

COS has little direct effect on well-being. It shows no prompts, notifications, or UI on web pages, adds no channel between people, and does not change what content people see, so it offers no new primitive for harassment, manipulative design, or compulsive use. Its effects are faster loads and fewer downloads.

The stress COS could cause comes from surveillance: the worry that a shared cache reveals where someone has been. The privacy mitigations, including a rate limit in the form of the [cross-site lookup budget](README.md#cross-site-lookup-budget), hold without users having to make decisions about them. Users who want more control have the opt-outs described in [question 05](#05-can-people-choose-not-to-use-features-of-your-specification). A user agent that asks the user to free up storage under pressure should do so sparingly.

## 09. What are the power dynamics at play in implementations of your specification?

- **Popular resources gain an advantage.** Libraries, fonts, and models already on the PHL load faster for users who have them cached. This can make developers favor established resources and versions over new ones. The same-site and list scopes give every developer COS benefits within their own sites and partners without any list. The HTTP Archive source admits any widely deployed file regardless of who publishes it, and the [nuxt-cos source](public-hash-list/implementation/README.md#build-tool-source-nuxt-cos--vite-plugin-cross-origin-storage) shows that reproducibly built chunks can qualify too.
- **Large platforms are well represented in the PHL sources.** Several of today's sources are Google services (Hosted Libraries, Chromium's pervasive resources, the YouTube player, the Maps JavaScript API, and Google Fonts), and the PHL explainer itself notes the anti-competitive optics of a list that favors one vendor's CDNs. The governance model is designed to counter this (see [question 10](#10-what-points-of-centralization-does-your-feature-bring-to-the-web-platform)), and source additions are open to proposals.
- **CDN operators see fewer requests.** A COS hit makes no network request, so CDNs see less traffic and less of the analytics that come with it. Replacing CDNs is a [non-goal](README.md#non-goals): every file still has to be fetched once.
- **Users and their agents gain control.** The settings UI and extension APIs let users and the tools they choose inspect and block what COS holds.
- **Sites keep control over their frames.** Permissions Policy keeps third-party embeds from using COS unless the embedding site allows it.

## 10. What points of centralization does your feature bring to the web platform?

The PHL is the one central point. A single list decides which files any origin may discover, which makes its maintainers a gatekeeper for global sharing. The benefit is that the privacy guarantee is the same in every browser and open to audit. Per-vendor lists would fragment the guarantee and be opaque (see [Alternatives considered](public-hash-list/phl-explainer.md#alternatives-considered)).

The PHL explainer bounds that gatekeeping power:

- The list is modeled on the Public Suffix List and proposed for WHATWG governance, with editors from at least two browser vendors, two-organization approval for manual additions, a thirty-day comment period for source changes, and escalation to the WHATWG Steering Group.
- The build pipeline is public and reproducible, so anyone can regenerate and challenge every entry.
- The list only gates the global scope. Same-site and list sharing work without it.
- Presence on the list never forces disclosure. A user agent may drop entries from its own copy at any time.

Today, the list and its pipeline live in this WICG repository, maintained by one browser vendor's staff. The [PHL explainer](public-hash-list/phl-explainer.md) describes this as an interim step, and the move to a cross-vendor repository has not happened yet. The AI section also relies on a single model hub today. The design names it as one instance of "a recognized public model hub", and other hubs can be added through the same governance process.

COS reduces centralization elsewhere. Because files are identified by content, the same bytes from any host are one entry, so no particular CDN is privileged by the cache.

## 11. How does your new technology open up ways in which people might be surveilled?

A cache shared across sites lets a site ask whether the user holds a file another site stored. That can enable [cross-site leaks, history leaks, and third-party cookie replacement](README.md#privacy-considerations). The [privacy analysis](privacy.md) covers fourteen attacks and the mitigations that bound them: same-site default scope, the header-authorized and capped `origins` list, the PHL, GREASE'ing, a cross-site lookup budget per top-level site, a user activation gate before global sharing takes effect, sharing keyed to the top-level site, storage and write limits, and developer guidance. None of them depends on third-party cookie settings.

Users can see which files are stored and which origins accessed each one. That settings UI reveals browsing information to anyone with access to the browser profile, as browsing history does. Provenance records such as the URL a file came from are kept out of reach of web content and shown only in the user agent's own UI, its developer tools, and permission-gated extension APIs (see [Provenance metadata](https://wicg.github.io/cross-origin-storage/#provenance-metadata)).

User agents do not notify users of individual lookups. The budget limits probing to a few lookups per site per week whether or not the user notices, so users do not need to change their browsing to protect themselves.

Bystanders are not affected: COS stores public files and holds no information about people other than the device's user.

## 12. To what extent do the features in your specification impact the natural environment?

Reducing redundant transfer and storage is one of the [goals](README.md#goals) of COS, following the Ethical Web Principles' call for an [environmentally sustainable platform](https://w3ctag.github.io/ethical-web-principles/#sustainable). Every hit avoids a download, and every file shared across sites is stored once. For scale, the four Flutter CanvasKit builds in [use case 2](README.md#use-case-2-large-wasm-modules) account for about 11.7 TB of transfer per day across a few thousand hosts, part of which is the same users fetching the same bytes on different hosts. For AI models, a single avoided download is several gigabytes. Sharing [derived artifacts](README.md#derived-artifacts) would also save the energy of recompiling the same shaders and models on every site. Lower storage duplication reduces pressure to buy devices with more storage.

Some effects run the other way:

- Cheaper reuse of large models may encourage sites to ship larger models than they would otherwise, which could offset part of the savings.
- GREASE'ing deliberately causes some re-downloads. User agents must not apply it to very large files.
- The PHL pipeline runs weekly. A committed [download cache](public-hash-list/implementation/README.md#download-cache) keeps it from re-fetching unchanged files, which saves about 43,000 requests and 3 GiB per run.

The [Resource Timing](README.md#resource-timing) integration lets sites measure the bytes they no longer transfer.

## 13. What is the expected lifetime of your specification feature(s)?

COS is intended to be long-lived. It is designed to outlast changes in its parameters:

- **Hash algorithms.** Every request names its algorithm (SHA-256 today), and the PHL declares algorithms per section, so a migration can add a new algorithm alongside the old one.
- **PHL contents and governance.** The specification depends only on whether a hash is on the list, so sources, thresholds, and governance can evolve without changes to the specification.
- **Deprecation.** COS is a progressive enhancement, so removing it would turn every hit into a network fetch. Pages would keep working at the cost of extra downloads.

COS entries contain the bytes of public files, with no MIME type, URL, or other metadata, and no data about the user. The data COS records about a person's activity is which origins stored or accessed each file, the lookup budget, and the write limit. Clearing a site's data removes that site's usage records from every file and resets its budget and limit. Users can delete any file through the settings UI, and any private provenance record a user agent keeps is discarded with the file or with the origin it is attributed to.
