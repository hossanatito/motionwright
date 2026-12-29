# What the audit says about HyperFrames' packages

Checked on 29 December 2026, for HyperFrames 0.10.80. `npm audit` in the sync test's folder lists 12 packages: 11 high and 1 moderate. **None of them can be reached from the plugin, and none is in the app.**

They come down to nine faults in two small packages, `css-what` and `domutils`. The other ten are listed only because they use one of those two, directly or through each other. `pnpm audit` for the whole repository finds the same nine faults and no others.

## Why they are out of reach

The plugin takes one file from HyperFrames: `@hyperframes/core/dist/hyperframe.runtime.iife.js`, which runs inside the graphic's page in Chrome. It does not import HyperFrames' code for Node, where both packages are used to read HTML. It does not install `@hyperframes/producer` or `@hyperframes/engine` at all, and never reads a graphic's HTML in Node: Chrome does that.

What is shipped was searched, not only what is declared. `prepare-runtime.mjs` bundles the plugin into one file. Its packages are `puppeteer-core` and what that needs; `licences.json` beside the bundle lists them all, with what is inside HyperFrames' own file. Neither `css-what` nor `domutils` is among them, and no text from either is in the bundle or in the runtime file.

All nine faults also need a hostile or broken page, and at worst make a program slow, stop it, or let a selector say more than was meant. In the app that page would be a graphic of the user's own, in a sandboxed page or in a Chrome with no network.

## The faults

| Package | Fault | Severity | Verdict |
| --- | --- | --- | --- |
| `css-what` 6.2.2 | [Writes selectors back without escaping them](https://github.com/advisories/GHSA-4x64-245j-54h4) | Moderate | Not reachable: not shipped |
| `css-what` 6.2.2 | [Deeply nested selectors overflow the parser](https://github.com/advisories/GHSA-2xp8-p559-r942) | Moderate | Not reachable: not shipped |
| `css-what` 6.2.2 | [Writing deeply nested selectors overflows the stack](https://github.com/advisories/GHSA-9j36-46c5-8qff) | Moderate | Not reachable: not shipped |
| `domutils` 3.2.2 | [`removeSubsets()` is slow on large documents](https://github.com/advisories/GHSA-42h4-gpjh-8xhf) | High | Not reachable: not shipped |
| `domutils` 3.2.2 | [`getFeed()` multiplies nested feed items](https://github.com/advisories/GHSA-67qx-9g9r-35qr) | High | Not reachable: not shipped |
| `domutils` 3.2.2 | [`find()` and `findAll()` are slow on nested documents](https://github.com/advisories/GHSA-qx47-vpjg-465w) | Moderate | Not reachable: not shipped |
| `domutils` 3.2.2 | [Reading the text of nested documents overflows the stack](https://github.com/advisories/GHSA-f3vc-4w2g-4762) | Moderate | Not reachable: not shipped |
| `domutils` 3.2.2 | [`findOne()` and others overflow the stack](https://github.com/advisories/GHSA-5pwf-qwq7-cwxj) | Moderate | Not reachable: not shipped |
| `domutils` 3.2.2 | [Comparing the positions of nested nodes is slow](https://github.com/advisories/GHSA-pvqx-4ghw-x6gp) | Moderate | Not reachable: not shipped |

## The packages `npm audit` names

| Package | Severity | Named because of | Verdict |
| --- | --- | --- | --- |
| `css-what` | Moderate | Its own faults | Not shipped |
| `domutils` | High | Its own faults | Not shipped |
| `css-select` | High | `css-what`, `domutils` | Not shipped |
| `htmlparser2` | High | `domutils` | Not shipped |
| `linkedom` | High | `css-select`, `htmlparser2` | Not shipped |
| `@hyperframes/core` | High | `linkedom` and the three below | One file is shipped, which has none of these in it |
| `@hyperframes/lint` | High | `linkedom`, `htmlparser2` | Not shipped |
| `@hyperframes/parsers` | High | `linkedom`, `htmlparser2` | Not shipped |
| `@hyperframes/studio-server` | High | `linkedom` | Not shipped |
| `@hyperframes/share` | High | `linkedom` | Not shipped |
| `@hyperframes/engine` | High | `linkedom` | Not installed for the app; only the sync test has it |
| `@hyperframes/producer` | High | `linkedom` | Not installed for the app; only the sync test has it |

## When to look again

When HyperFrames is upgraded, or if the plugin starts to import anything of HyperFrames' in Node. The packages stay in `node_modules` on a developer's computer, so `pnpm audit` goes on listing them until HyperFrames moves to newer ones.
