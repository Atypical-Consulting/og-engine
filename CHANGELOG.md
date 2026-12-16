# Changelog

## [0.4.0](https://github.com/Atypical-Consulting/og-engine/compare/v0.3.0...v0.4.0) (2026-12-16)


### Features

* **admin:** accept ADMIN_STATS_TOKEN on the analytics read routes (ATY-174) ([#98](https://github.com/Atypical-Consulting/og-engine/issues/98)) ([9ff1702](https://github.com/Atypical-Consulting/og-engine/commit/9ff17028e000d592e6eb3d374f8716d877605755))
* **admin:** assert the Payment Link charges the Price we provision from (ATY-401) ([10dee3d](https://github.com/Atypical-Consulting/og-engine/commit/10dee3de68bb0e7d85ac79403c909088892ac428))
* **admin:** count API keys that authenticate without a resolvable plan (ATY-396) ([#195](https://github.com/Atypical-Consulting/og-engine/issues/195)) ([3f15928](https://github.com/Atypical-Consulting/og-engine/commit/3f15928f076c0ca8cd37b85d20f467f5ccde5c68))
* **admin:** create a tier's Stripe Payment Link against its configured Price (ATY-400) ([0913e66](https://github.com/Atypical-Consulting/og-engine/commit/0913e661eda78c4af91a71da01bf3e8fd650ba62))
* **admin:** create a tier's Stripe Payment Link against its configured Price (ATY-400) ([c7d937a](https://github.com/Atypical-Consulting/og-engine/commit/c7d937a1fd321c3db11698c921e7e1c7d8ad09a4))
* **admin:** report Price tax_behavior and each link's tax/tax-id/address collection (ATY-457) ([7162fa4](https://github.com/Atypical-Consulting/og-engine/commit/7162fa4102a3fc0da511b2d25fa368b4f11b6a5a))
* **admin:** report Price tax_behavior and each link's tax/tax-id/address collection (ATY-457) ([05cf8cc](https://github.com/Atypical-Consulting/og-engine/commit/05cf8cccb765cfe7b283c04f3a14827422eb96e5))
* **analytics:** expose plan_gate_rejections on a read route (ATY-404) ([7ad35b7](https://github.com/Atypical-Consulting/og-engine/commit/7ad35b7a989525f3f3761a42e4ab1ef560d0cfbc))
* **analytics:** expose plan_gate_rejections on a read route (ATY-404) ([cea0b15](https://github.com/Atypical-Consulting/og-engine/commit/cea0b15b4c659d496ac887acfdd63badc152937a))
* **analytics:** log every 402 plan_required refusal ([8203a24](https://github.com/Atypical-Consulting/og-engine/commit/8203a2461ab8a70e0600d63889c94db7b4ca9db9))
* **analytics:** record the upgrade click with its outcome (ATY-497) ([#209](https://github.com/Atypical-Consulting/og-engine/issues/209)) ([746ba7d](https://github.com/Atypical-Consulting/og-engine/commit/746ba7d74b23728391c2f8ed618ed1e3ec4ce8eb))
* **bench:** measure process cold start, and retire "zero cold start overhead" (ATY-226) ([#128](https://github.com/Atypical-Consulting/og-engine/issues/128)) ([a5a4829](https://github.com/Atypical-Consulting/og-engine/commit/a5a48297bc10994c9d69bdcc9ab86411d4aa3bff))
* **billing:** confirm a paid step-down instead of saying nothing ([#168](https://github.com/Atypical-Consulting/og-engine/issues/168)) ([61b2594](https://github.com/Atypical-Consulting/og-engine/commit/61b25940b6511d1d78af7acf590b4fd52aacbe45))
* **billing:** confirm a paid step-down instead of saying nothing (ATY-337) ([eb59993](https://github.com/Atypical-Consulting/og-engine/commit/eb599931774247585a840f4c9af0b77938ebe489))
* **billing:** confirm a paid step-down instead of saying nothing (ATY-337) — merge after [#161](https://github.com/Atypical-Consulting/og-engine/issues/161) ([61b2594](https://github.com/Atypical-Consulting/og-engine/commit/61b25940b6511d1d78af7acf590b4fd52aacbe45))
* **email:** apply downgrade-email revision 4 to sendTierDowngradeEmail ([#225](https://github.com/Atypical-Consulting/og-engine/issues/225)) ([15da15c](https://github.com/Atypical-Consulting/og-engine/commit/15da15cc4b53904a8a35da901f3d416021a3b1a3))
* **pricing:** point the Scale CTA at /upgrade/scale now that the link exists (ATY-400) ([#196](https://github.com/Atypical-Consulting/og-engine/issues/196)) ([fd86292](https://github.com/Atypical-Consulting/og-engine/commit/fd862920cfe82ff836dc427761b3870066ac2675))
* say why the ceiling is held, on the dashboard, in /usage, in the spec and in the docs ([#221](https://github.com/Atypical-Consulting/og-engine/issues/221)) ([86a28f6](https://github.com/Atypical-Consulting/og-engine/commit/86a28f6144dc876bf0415855972d9a1b29ba7fce))
* **usage:** instrument per-template render share ([#130](https://github.com/Atypical-Consulting/og-engine/issues/130)) ([1c191d9](https://github.com/Atypical-Consulting/og-engine/commit/1c191d9310638e4ef1e611242968dc18774a385b))


### Bug Fixes

* **admin:** keep Stripe's refusal message in the token-gated error log (ATY-402) ([#191](https://github.com/Atypical-Consulting/og-engine/issues/191)) ([776bbae](https://github.com/Atypical-Consulting/og-engine/commit/776bbae1c2055ff8600fc604ba60062ba6eb5e8d))
* **admin:** mirror an existing tier's Payment Link settings onto a new one (ATY-400) ([8b83ec7](https://github.com/Atypical-Consulting/og-engine/commit/8b83ec771fa6bca0d7e09f53710b4c5e91f10683))
* **admin:** retryable Payment Link create, and a create job that survives its own success (ATY-402) ([#182](https://github.com/Atypical-Consulting/og-engine/issues/182)) ([9c26a6c](https://github.com/Atypical-Consulting/og-engine/commit/9c26a6cc30d30ea537bff18a414d3b72f7a7f568))
* **admin:** stop asking paymentLinks.list to expand line_items (ATY-400) ([#186](https://github.com/Atypical-Consulting/og-engine/issues/186)) ([46652f1](https://github.com/Atypical-Consulting/og-engine/commit/46652f1845252cf490bb6adb1e1e9399c3763b69))
* **admin:** stop mirroring tax_id_collection.required onto a disabled link (ATY-402) ([#194](https://github.com/Atypical-Consulting/og-engine/issues/194)) ([1b3ca40](https://github.com/Atypical-Consulting/og-engine/commit/1b3ca404724c7c7f96158ec56b882423c885d50d))
* **admin:** stop sending customer_creation on a subscription Payment Link ([afd0e90](https://github.com/Atypical-Consulting/og-engine/commit/afd0e904c70fff896e05d82dde05c91e564a4326))
* **admin:** stop sending customer_creation on a subscription Payment Link (ATY-402) ([8442598](https://github.com/Atypical-Consulting/og-engine/commit/844259888d10bd365fc2a92bb10d97872845611d))
* **analytics:** exclude reserved-domain probe accounts from the funnel ([#86](https://github.com/Atypical-Consulting/og-engine/issues/86)) ([a6fa1f2](https://github.com/Atypical-Consulting/og-engine/commit/a6fa1f2190fbfe6c616de2a5c33c11396196b627))
* **api:** make /validate work with just a title, and /render honestly require format ([#142](https://github.com/Atypical-Consulting/og-engine/issues/142)) ([4b842cb](https://github.com/Atypical-Consulting/og-engine/commit/4b842cb4a5bd9a3ede3b84ab3128bbd574fbb9f5))
* **api:** stop GET /usage returning 429 at quota, split quotaGate() out of auth (ATY-298) ([#149](https://github.com/Atypical-Consulting/og-engine/issues/149)) ([63cf48a](https://github.com/Atypical-Consulting/og-engine/commit/63cf48ab599a2fa3f7eae805a6df479c96125f8a))
* **auth:** delete the unimplemented cdn feature gate ([fb353a2](https://github.com/Atypical-Consulting/og-engine/commit/fb353a2a80b0613e1399a544a09f45b8fcec5093))
* **batch:** implement the /render/batch partial-failure contract and correct both batch doc pages ([#121](https://github.com/Atypical-Consulting/og-engine/issues/121)) ([d83631f](https://github.com/Atypical-Consulting/og-engine/commit/d83631f4f8404291c3703c1ca602868c19892ee3))
* **billing:** a plan downgrade no longer 429s the customer ([#161](https://github.com/Atypical-Consulting/og-engine/issues/161)) ([88a6689](https://github.com/Atypical-Consulting/og-engine/commit/88a66893be1be737dd9ac3b295cf3a320a641701))
* **billing:** give /dashboard/billing a real upgrade control (ATY-465) ([#208](https://github.com/Atypical-Consulting/og-engine/issues/208)) ([576d670](https://github.com/Atypical-Consulting/og-engine/commit/576d6706013cfdf2c0f9f50a8c2ea1e8f53e6ba4))
* **billing:** keep the paid quota ceiling when a plan switch lowers it (ATY-337) ([bfda7da](https://github.com/Atypical-Consulting/og-engine/commit/bfda7da275ea6f0040c3aec0c16cad379380d5d4))
* **billing:** meter /render/batch per render, not per request ([#123](https://github.com/Atypical-Consulting/og-engine/issues/123)) ([57c97a0](https://github.com/Atypical-Consulting/og-engine/commit/57c97a031726f53712372a6d0a914b64f6ac2800))
* **billing:** point the 402 plan_required refusal at the tier that unlocks it ([#202](https://github.com/Atypical-Consulting/og-engine/issues/202)) ([c7fa9ce](https://github.com/Atypical-Consulting/og-engine/commit/c7fa9ce83f409d0c0b8f6923fd3fb58b67be6e0e))
* **docs+openapi:** land the last ATY-87 count rows and stop the spec contradicting the schema ([#104](https://github.com/Atypical-Consulting/og-engine/issues/104)) ([d14d1f3](https://github.com/Atypical-Consulting/og-engine/commit/d14d1f3d2a7a05338258cd0f2419f1506d46b5d7))
* **docs:** free quota resets at 00:05 UTC, not 00:00, in errors.mdx ([#146](https://github.com/Atypical-Consulting/og-engine/issues/146)) ([5f6da0f](https://github.com/Atypical-Consulting/og-engine/commit/5f6da0f15812dc47a1d8f2de3ec6595a0ed3342f))
* **docs:** point the benchmark source link at the real repo and branch (ATY-259) ([8ffeb10](https://github.com/Atypical-Consulting/og-engine/commit/8ffeb102942c097bec07022d4295d70322432c76))
* **docs:** point the benchmark source link at the real repo and branch (ATY-259) ([c3c6465](https://github.com/Atypical-Consulting/og-engine/commit/c3c6465d24e44ef7c6c2d13623e2109fdf95bc24))
* **docs:** X-RateLimit-* headers are a per-minute request window, not a monthly quota ([#106](https://github.com/Atypical-Consulting/og-engine/issues/106)) ([1095fd8](https://github.com/Atypical-Consulting/og-engine/commit/1095fd8c91126e0548571c08b1bd7ec62597ca65))
* **email:** stop naming a ceiling the customer never held (ATY-337) ([af1a68e](https://github.com/Atypical-Consulting/og-engine/commit/af1a68ec6de408df9467ff7b33f9c2b67cd8db2f))
* **engine:** CJK line breaking, including the Korean case ICU does not segment ([#113](https://github.com/Atypical-Consulting/og-engine/issues/113)) ([e3696e8](https://github.com/Atypical-Consulting/og-engine/commit/e3696e86bd5653a83f739f9f16b25c19880575ca))
* **fonts:** bundle Noto Color Emoji so emoji have a glyph source in the image ([d7b698a](https://github.com/Atypical-Consulting/og-engine/commit/d7b698abe1e55f2c99d133f2adff05e8191abfd7))
* **fonts:** make emoji and ★ actually render in the production image ([f07f014](https://github.com/Atypical-Consulting/og-engine/commit/f07f014475e2868a12e04fe07db5d12ac5533083))
* **fonts:** name the fallback families so the canvas actually reaches them ([8dacbb0](https://github.com/Atypical-Consulting/og-engine/commit/8dacbb08b1a050eb9c4c1274653837d5156b2e25))
* **gates:** enforce custom_templates on Scale, and log every refusal ([4a8efd8](https://github.com/Atypical-Consulting/og-engine/commit/4a8efd8b7dba6d172e02f2d2897d1508c4a2ff76))
* make WebP free on every plan in code and technical docs ([#108](https://github.com/Atypical-Consulting/og-engine/issues/108)) ([6dfe254](https://github.com/Atypical-Consulting/og-engine/commit/6dfe2540e0331105a7418b3e1fc8965ddabc5f3a))
* **quota:** reset free-tier usage on read, and alert when the monthly cron breaks (ATY-271) ([#141](https://github.com/Atypical-Consulting/og-engine/issues/141)) ([584f1bc](https://github.com/Atypical-Consulting/og-engine/commit/584f1bc1419559561b17d3b077132fecbee3f40d))
* **rate-limit:** give each mounted limiter its own bucket namespace ([7d6556b](https://github.com/Atypical-Consulting/og-engine/commit/7d6556b5f983b9b0c383c4b53ffc020aacbf817c))
* **rate-limit:** integration of [#173](https://github.com/Atypical-Consulting/og-engine/issues/173) (attested client IP) + [#114](https://github.com/Atypical-Consulting/og-engine/issues/114) (namespaced buckets) ([1f02e80](https://github.com/Atypical-Consulting/og-engine/commit/1f02e80ab221d20575e2c2403a8fd12515aaa4d9))
* **readme:** correct the alternatives-table format count to 6 ([34a9b75](https://github.com/Atypical-Consulting/og-engine/commit/34a9b751cf5775f5edd0e6d3e5f209d3f246378e))
* **readme:** stop claiming emoji support and correct the font count ([8bf40e2](https://github.com/Atypical-Consulting/og-engine/commit/8bf40e2221ce48e8143c683980f2ffea95c83a93))
* **readme:** stop claiming emoji support, correct the font count, format count and canvas link ([02f725e](https://github.com/Atypical-Consulting/og-engine/commit/02f725ef216f6f900cec85b458a4d191588a052a))
* **render:** gate the custom: branch, and key its cache per owner ([a8aad67](https://github.com/Atypical-Consulting/og-engine/commit/a8aad679a07c03d53890eda9d3fc0e5fcd8999c4))
* **render:** reject custom: where it was never resolved ([a9b929e](https://github.com/Atypical-Consulting/og-engine/commit/a9b929e959f475348637d024aa1f2f831ff13b44))
* **scripts:** retry transient network errors in download-fonts ([#122](https://github.com/Atypical-Consulting/og-engine/issues/122)) ([f0dbb83](https://github.com/Atypical-Consulting/og-engine/commit/f0dbb832098042dd67fc2b7f8365770bb906eba9))
* **security:** echo the limiter's client-IP verdict on /health (ATY-132) ([c07a8ba](https://github.com/Atypical-Consulting/og-engine/commit/c07a8bae4ae2c093e42587ec72122ca05ece239e))
* **security:** key the rate limiter on a proxy-attested client IP (ATY-132) ([a67b2c1](https://github.com/Atypical-Consulting/og-engine/commit/a67b2c1903d09a279a1849a57336dc4bdefaccbd))
* **site:** 301 the retired blog slug instead of serving a 200 meta-refresh stub ([e4c577a](https://github.com/Atypical-Consulting/og-engine/commit/e4c577ad3fcf79a44a1eeac1c57f6dd39b13ce06))
* **site:** 301 the retired blog slug instead of serving a 200 meta-refresh stub ([5a77543](https://github.com/Atypical-Consulting/og-engine/commit/5a775435dcca576617a35c143920a49217a495db))
* **site:** drop the Pretext attribution from the money pages, and delete the stale openapi.json (ATY-182) ([#99](https://github.com/Atypical-Consulting/og-engine/issues/99)) ([4921253](https://github.com/Atypical-Consulting/og-engine/commit/49212535557b39b19c2d0232c77c6157ca37ae86))
* **site:** land the ~22ms homepage speed claims (ATY-176) ([#94](https://github.com/Atypical-Consulting/og-engine/issues/94)) ([db81240](https://github.com/Atypical-Consulting/og-engine/commit/db81240a9aef62b3863ccbabceef82649aee2c51))
* **site:** remove unsourced speed multipliers from site components ([#102](https://github.com/Atypical-Consulting/og-engine/issues/102)) ([e66aeae](https://github.com/Atypical-Consulting/og-engine/commit/e66aeae8129fd6e380b8155cb2849c5456ad3f4b))
* **site:** seed hero and benchmark counters at their target, not at zero ([#111](https://github.com/Atypical-Consulting/og-engine/issues/111)) ([bcc33da](https://github.com/Atypical-Consulting/og-engine/commit/bcc33da4c5f32d421b096b007d58f6f3a75d165b))
* **site:** stop calling the client-side output gallery server-rendered (ATY-210) ([#190](https://github.com/Atypical-Consulting/og-engine/issues/190)) ([4b253cb](https://github.com/Atypical-Consulting/og-engine/commit/4b253cb0bfbe57d223bc6700cdd6401dc63903f5))
* **templates:** run the custom_templates gate after auth, per route ([2c50c47](https://github.com/Atypical-Consulting/og-engine/commit/2c50c47b409d6d3a997824bb5c2dbbeb6e25b1a3))
* **test:** add period_event_created to the billing-view UserRecord fixture (ATY-337) ([f0bd38b](https://github.com/Atypical-Consulting/og-engine/commit/f0bd38bf6c237f1e3ce996b2131f38cd87f12563))
* **usage:** log the real request payload, card format and template (ATY-305) ([#153](https://github.com/Atypical-Consulting/og-engine/issues/153)) ([d8f8683](https://github.com/Atypical-Consulting/og-engine/commit/d8f8683d3d77e714e5c8ada94334eb0854456dbe))
* **webhooks:** do not congratulate a mid-period downgrade ([f57ef28](https://github.com/Atypical-Consulting/og-engine/commit/f57ef280cb480d92e35b473395a28404c3d22c8b))
* **webhooks:** do not congratulate a mid-period downgrade, and log the drops that are left ([35a9401](https://github.com/Atypical-Consulting/og-engine/commit/35a94010d7ca92843e212da080d6fd0ba3288676))
* **webhooks:** handle payment failure, refund and pause ([#218](https://github.com/Atypical-Consulting/og-engine/issues/218)) ([f963d46](https://github.com/Atypical-Consulting/og-engine/commit/f963d463d38c19893185ef611aa7f50be49bcd72))
* **webhooks:** log the event types the switch has no case for ([#216](https://github.com/Atypical-Consulting/og-engine/issues/216)) ([3e5eced](https://github.com/Atypical-Consulting/og-engine/commit/3e5eced0d2bde4dd4b92ea2cc91a711c3914de38))
* **webhooks:** log the silent-drop branches that are left ([70003cb](https://github.com/Atypical-Consulting/og-engine/commit/70003cb3ef003c047c27f12b506fe8d40d6bf2bc))
* **webhooks:** persist and expose paid Stripe events that provisioned nobody (ATY-30) ([#169](https://github.com/Atypical-Consulting/og-engine/issues/169)) ([8183950](https://github.com/Atypical-Consulting/og-engine/commit/81839508bf0557f9b0d3fae57e6b3a1f87f8a1f9))


### Performance Improvements

* **deps:** pin @napi-rs/canvas to 1.0.11 ([#207](https://github.com/Atypical-Consulting/og-engine/issues/207)) ([0e29665](https://github.com/Atypical-Consulting/og-engine/commit/0e2966550a1afe62c6b119e6299b1f63518bd4c5))

## [0.3.0](https://github.com/Atypical-Consulting/og-engine/compare/v0.2.0...v0.3.0) (2026-12-07)


### ⚠ BREAKING CHANGES

* **auth:** POST /auth/register with an already-registered email now returns 409 account_exists with no credential in the body, where it previously returned 200 with the existing apiKey, plan and limit.

### Features

* **admin:** add read-only GET /admin/stats funnel endpoint ([#59](https://github.com/Atypical-Consulting/og-engine/issues/59)) ([8163ccc](https://github.com/Atypical-Consulting/og-engine/commit/8163cccb63178ce9042092dad47af8c627f0a088))
* **admin:** break /admin/stats renders down by plan x output format ([#63](https://github.com/Atypical-Consulting/og-engine/issues/63)) ([73182eb](https://github.com/Atypical-Consulting/og-engine/commit/73182eb845d193e20851d260d4aa39254965a549))
* **analytics:** measure docs page traffic and page→signup attribution ([#71](https://github.com/Atypical-Consulting/og-engine/issues/71)) ([edd63d2](https://github.com/Atypical-Consulting/og-engine/commit/edd63d24a698e5d4c079c1a68a7b258be4f9fd98))
* **growth:** route every purchase CTA through /upgrade/:plan ([#68](https://github.com/Atypical-Consulting/og-engine/issues/68)) ([de0711a](https://github.com/Atypical-Consulting/og-engine/commit/de0711a57bf42561c5752cfe32c477bbcae47bcf))
* **observability:** persist unhandled exceptions to SQLite + GET /admin/errors ([#75](https://github.com/Atypical-Consulting/og-engine/issues/75)) ([8c448fa](https://github.com/Atypical-Consulting/og-engine/commit/8c448fa627efb964b97bf6ecd3e0a4466994f7ff))
* **site:** put the signup form on the homepage and the pricing Free card ([#67](https://github.com/Atypical-Consulting/og-engine/issues/67)) ([5e97831](https://github.com/Atypical-Consulting/og-engine/commit/5e97831d333aa240ca17f2c62f06241959031655))


### Bug Fixes

* **admin:** scope /admin/stats to a read-only ADMIN_STATS_TOKEN ([#77](https://github.com/Atypical-Consulting/og-engine/issues/77)) ([fa9104d](https://github.com/Atypical-Consulting/og-engine/commit/fa9104d1f2233b3cbb405a0fb6c595c1e7adc9df))
* **ATY-78:** signup 500s on a pre-`users` SQLite volume ([#72](https://github.com/Atypical-Consulting/og-engine/issues/72)) ([ed88fb6](https://github.com/Atypical-Consulting/og-engine/commit/ed88fb6f0daf2514260c9188ec6b4cda424b1851))
* **auth:** POST /auth/register returns 409 account_exists instead of an existing API key ([#69](https://github.com/Atypical-Consulting/og-engine/issues/69)) ([014faa1](https://github.com/Atypical-Consulting/og-engine/commit/014faa19fc9adae8d8288ae2e8d7ed8c29868f1a))
* **billing:** an unmapped Stripe price id must not silently return 200 (ATY-40) ([#76](https://github.com/Atypical-Consulting/og-engine/issues/76)) ([bdc20c5](https://github.com/Atypical-Consulting/og-engine/commit/bdc20c5eb6765175db440e6bf4448ec8bf71ae0a))
* **billing:** normalize email so a mixed-case checkout upgrades the right account (ATY-58) ([#70](https://github.com/Atypical-Consulting/og-engine/issues/70)) ([d0feaee](https://github.com/Atypical-Consulting/og-engine/commit/d0feaeebed9238ef6a7547696347924fd61daa75))
* **deps:** patch Dependabot alerts; adopt release-please and docs build in CI ([#78](https://github.com/Atypical-Consulting/og-engine/issues/78)) ([3ec9780](https://github.com/Atypical-Consulting/og-engine/commit/3ec9780251d117e536364eeba3e058204dd5ff19))
* **deps:** update non-major dependencies ([#58](https://github.com/Atypical-Consulting/og-engine/issues/58)) ([514fdc8](https://github.com/Atypical-Consulting/og-engine/commit/514fdc8266b8d7dd8d9c14aaed7019dc9b71469f))
* **health:** report version from package.json ([cc20779](https://github.com/Atypical-Consulting/og-engine/commit/cc20779467c417ef1c06e12211f31eb9dc5a81bd))
* **openapi:** advertise og-engine.com as the Production server ([#74](https://github.com/Atypical-Consulting/og-engine/issues/74)) ([293d961](https://github.com/Atypical-Consulting/og-engine/commit/293d9617af2c914be27a7991a8d623686c5a3674))
* **webhooks:** make Stripe deliveries idempotent and ordering-safe ([#62](https://github.com/Atypical-Consulting/og-engine/issues/62)) ([79b4231](https://github.com/Atypical-Consulting/og-engine/commit/79b4231a07cf5dac55e2fdddbc94f75f4dc02999))
* **webhooks:** resolve checkout by account id before the email join ([#65](https://github.com/Atypical-Consulting/og-engine/issues/65)) ([24d7e01](https://github.com/Atypical-Consulting/og-engine/commit/24d7e0115e221008b3fc8524ea7dbf7c28516d8c))
* **webhooks:** send Stripe emails off the critical path ([2e9b351](https://github.com/Atypical-Consulting/og-engine/commit/2e9b351e5099854f3250875654f3d2e8810c2990))
* **webhooks:** send Stripe emails off the critical path ([1dab347](https://github.com/Atypical-Consulting/og-engine/commit/1dab347d4066d6bd9c341661c0794c480841004d))
