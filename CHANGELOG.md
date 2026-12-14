# Changelog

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
