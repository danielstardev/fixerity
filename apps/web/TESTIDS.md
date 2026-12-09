# data-testid catalogue (apps/web)

Stable hooks for browser tests. `<x>` is a dynamic value (an id, rank, index or code).

## Everywhere
- `demo-banner` — "DEMO MODE" banner (only when `/v1/me` reports `demo_mode`)
- `page-title` — the page heading
- `nav-<name>` — navigation links. Customer: dashboard, new-request, jobs, payments, settings. Shop: dashboard, onboarding, agent, proposals, jobs, payments, performance. Ops: dashboard, queue, pricing, shops, supply-gaps. Public header: login (Log In; on the home page this button is home-login instead), join (Join Fixerity), register-customer (For Customers), register-shop (For Tradespeople), dashboard (replaces Log In / Join when signed in)
- `nav-user` — signed-in name and role
- `signout` — sign-out button
- `not-allowed` — shown when the signed-in role may not use the area
- `loading`, `empty`, `error-box`, `retry` — loading text, empty state, API error box, its retry button
- `notifications-unread`, `notification-<KIND>`, `notification-read` — notification panel (dashboards)

## / (home)
- `home-login` (header Log In), `home-get-started` (hero button, signed out), `home-dashboard` (hero button, signed in), `home-register-customer` (Join as a Customer), `home-register-shop` (Join as a Tradesperson), `home-join-today` (closing band)

## /login
- `login-role-customer` / `login-role-shop` (Customer / Tradesperson tabs), `login-role-ops` (Operations staff sign-in link; while it is active the tabs are replaced by `login-staff-notice` and `login-role-customer` is the link back), `login-form` (carries `data-role`: customer | shop | ops; `/login?role=shop` or `ops` preselects), `login-email`, `login-password`, `login-submit`, `login-forgot`

## /register/customer, /register/shop
- `register-name`, `register-email`, `register-password`, `register-submit`; shop also `register-business`

## /forgot-password
- `forgot-email`, `forgot-submit`, `forgot-message`
- `mailbox-read`, `mailbox-empty`, `mailbox-item-<n>`, `mailbox-link-<n>` — local dev mailbox helper
- `reset-password`, `reset-submit`, `reset-done` — with `?token=`

## /customer/dashboard
- `new-request-link`, `dashboard-proposal-link`, `requests-table`, `request-link`, `jobs-table`, `job-row-<job_id>`, `job-link`

## Agent conversation (shared by /shop/agent and /customer/requests/new)
- `agent-log`, `agent-message-user`, `agent-message-agent`, `agent-thinking`
- `agent-input`, `agent-send`, `agent-mic` (only in browsers with speech recognition)
- `agent-suggestions`, `agent-suggestion-<n>` (one-tap answers to the agent's question)
- `agent-panel` (what the agent knows / understood)

## /customer/requests/new
- The page is the conversation above. When the agent has enough it files the request and the page goes to `/customer/requests/<id>`.
- `request-manual` (collapsed fallback form; the ids below are inside it)
- `request-description`, `request-address`, `request-address-fixture-<0..3>`, `request-lat`, `request-lng`
- `request-window-start`, `request-window-end`, `request-budget`, `request-urgency`, `request-files`
- `request-local-error`, `request-submit`

## /customer/requests/[id]
- `jsr-stage` (badge; `data-status` holds the pipeline stage), `jsr-status`, `jsr-message`, `safety-notice`
- `proposal-link` (current proposal), `job-link`, `request-retry`, `request-edit-toggle`, `request-cancel`
- `clarification`, `clarify-question`, `clarify-option-<option_id>`
- `no-match`, `relax-<TIME_WINDOW|BUDGET>`
- `edit-form`, `edit-window-start`, `edit-window-end`, `edit-budget`, `edit-urgency`, `edit-clear-window`, `edit-clear-budget`, `edit-submit`
- `candidates-table`, `candidate-row-<rank>` (`data-available` true/false), `proposal-history`

## /customer/proposals/[id]
- `proposal-status` (`data-status`), `proposal-reason`, `proposal-progress`, `proposal-booked`, `proposal-job-link`, `proposal-back-to-request`
- `payment-status`, `payment-action-box`, `payment-complete-action`, `payment-fail-action`
- `proposal-price`, `proposal-ceiling`, `proposal-pdf`
- `proposal-flags`, `flag-<insurance_unverified|budget_ceiling_exceeded|scope_warning>`, `ack-<flag>` (acknowledgement checkbox)
- `proposal-confirm`, `proposal-decline-reason`, `proposal-decline`, `alternatives-table`

## /customer/jobs, /customer/jobs/[id]
- `jobs-table`, `job-row-<job_id>`, `job-link`
- `job-status` (`data-status`), `payment-status`, `payment-hold`, `invoice-table`, `invoice-total`, `invoice-status`, `dispute-box`, `dispute-status`, `job-timeline`
- `no-show-box`, `your-rating`
- `rate-form`, `rate-<1..5>`, `rate-text`, `rate-submit`
- `dispute-form`, `dispute-reason`, `dispute-description`, `dispute-files`, `dispute-submit`

## /customer/payments
- `payment-notice`, `methods-table`, `method-row-<last4>`, `method-default`, `method-make-default`, `method-remove`
- `payment-methods`, `pay-step-card`, `card-form`, `card-<name|number|expiry|cvc|zip>`, `card-<field>-error`, `card-save`, `card-saved`, `card-saved-back`, `card-needed` — card entry (demo: test cards only, checked in the browser)
- `test-cards`, `test-card-<ok|decline|3ds|timeout|short>` — fills the form with that test card
- `proposal-card-add-payment` (dashboard), `proposal-needs-card`, `proposal-add-payment` (full review) — shown when no default card is saved
- `stripe-not-built` — notice when the server runs the Stripe gateway
- `payments-table`, `payment-row-<payment_id>`, `payment-status`, `receipt-toggle`
- `receipt`, `receipt-status`, `receipt-charged`, `receipt-ledger`

## /customer/settings
- `settings-name`, `settings-signout`

## /shop/dashboard
- `agent-state` (`data-status`: NOT CONFIGURED | INACTIVE | ACTIVE), `agent-flag-<FLAG>`
- `jobs-table`

## /shop/onboarding
- `onboarding-step-agent`, `onboarding-agent-link`
- `onboarding-step-payout`, `payout-link`, `payout-verified`
- `onboarding-step-documents`, `documents-verified`, `documents-table`, `document-kind`, `document-category`, `document-file`, `document-submit`
- `onboarding-step-activation`, `activation-blockers`, `request-activation`, `activation-requested`, `activation-active`

## /shop/agent
- The page is the conversation above, plus `agent-training-status`.

## /shop/proposals
- `shop-proposals-filter`, `shop-proposal-<id>` (card), `shop-proposal-status-<id>`, `shop-proposal-deadline-<id>`
- `shop-proposal-ack-<id>`, `shop-proposal-decline-reason-<id>`, `shop-proposal-decline-<id>`, `shop-proposal-pdf-<id>`

## /shop/jobs, /shop/jobs/[id]
- `jobs-table`, `job-row-<job_id>`, `job-link`
- `job-status`, `job-ack`, `job-arrived`, `job-completed`, `job-no-action`
- `invoice-form`, `invoice-desc-<n>`, `invoice-amount-<n>`, `invoice-remove-<n>`, `invoice-add-line`, `invoice-form-total`, `invoice-submit`, `invoice-result`
- `payment-status`, `transfer-status`, `payment-hold`, `invoice-table`, `invoice-total`, `invoice-status`, `dispute-box`, `job-timeline`

## /shop/payments
- `earnings-transferred`, `earnings-paid-jobs`, `earnings-pending-jobs`, `shop-payments-table`, `shop-payment-row-<job_id>`, `payment-status`, `transfer-status`

## /ops/dashboard
- Tiles (links): `tile-queue`, `tile-activation`, `tile-disputes`, `tile-payouts`, `tile-shops` (`data-tone` alert|calm when set)
- `dash-attention` (the eight most pressing open queue items), `attention-<item_id>` (`data-type`), `dashboard-queue-link`
- `dash-queue` and `dash-queue-<TYPE>` (links to `/ops/queue?type=<TYPE>`), `dash-requests`, `dash-proposals`, `dash-jobs` and `<those>-<code>` rows (for example `dash-jobs-SETTLED`; the visible text is plain language, the code is in the id)
- `dash-payments` (Money): `dash-money-held`, `dash-money-captured`, `dash-money-paid-out`, `dash-money-refunded`
- `dash-failed-payouts`, `failed-payout-<payment_id>`, `retry-payout-<payment_id>`
- `dash-recent-jobs`, `recent-job-<job_id>` (`data-status`)

## /ops/demo (demo mode only; `nav-demo`)
- `demo-controls`, `clock-now`, `clock-offset-hours`, `clock-advance-hours`, `clock-advance-submit`, `clock-reset`, `run-timers`, `run-timers-result`

## /ops/queue
- `queue-filter-type`, `queue-filter-status`, `queue-count`, `queue-item-<item_id>` (`data-type`), `queue-sla`, `queue-link-<item_id>`
- JSR_NEEDS_REVIEW: `classify-<item_id>`, `classify-text`, `classify-category`, `classify-subtype`, `classify-notes`, `classify-submit`, `classify-reject`
- INVOICE_CEILING_BREACH: `invoice-breach-<item_id>`, `invoice-breach-notes`, `invoice-approve-at-ceiling`
- Other types: `generic-resolve-<item_id>`, `resolve-action`, `resolve-notes`, `resolve-submit`

## /ops/shops, /ops/shops/[id]
- `ops-shops-table`, `ops-shop-row-<shop_id>`, `ops-shop-link`
- `ops-shop-state`, `ops-shop-flags`, `ops-documents-verified`
- `verify-documents`, `verify-payout`, `verify-license-<Category>`, `ops-documents-table`, `document-verify-<document_id>`, `document-reject-<document_id>`
- `ops-activation-blockers`, `shop-activate`, `shop-deactivate`
- `flag-code`, `flag-notes`, `shop-suspend`, `shop-reinstate`, `ops-performance-history`

## /ops/pricing
- `pricing-mode`, `pricing-group-<mae_result_id>`, `pricing-candidate-<candidate_id>`, `pricing-recommended`
- `pricing-approve-<mae_result_id>`, `pricing-no-adjustment-<mae_result_id>`, `pricing-override-value-<mae_result_id>`, `pricing-override-<mae_result_id>`

## /ops/disputes/[id]
- `dispute-status`, `job-status`, `payment-status`, `evidence-<object_id>`
- `resolve-form`, `resolve-outcome`, `resolve-amount` (PARTIAL only), `resolve-notes`, `resolve-submit`, `resolve-result`, `resolution-outcome`, `dispute-timeline`

## /ops/supply-gaps
- `gaps-filter-zip`, `gaps-filter-category`, `gaps-summary`, `gaps-table`, `gap-row-<gap_id>`

## Signed-in frame (customer and tradesperson pages)
- Sidebar: `nav-<name>`, `nav-user`, `signout`; top bar: `top-bell` (unread count, links to the dashboard activity panel)

## /customer/dashboard and /shop/dashboard
- `page-title` (welcome banner heading), `agent-hero`, `agent-hero-input`, `agent-hero-send` (customer card only)
- Tradesperson card holds the training conversation: `agent-log`, `agent-input`, `agent-mic`, `agent-send`, `agent-suggestion-<n>`; rules panel: `dashboard-training-status`, `dashboard-knowledge`, `dashboard-knowledge-coverage`
- Tradesperson shortcuts open dialogs: `dashboard-train-link`, `dashboard-rules-link`, `dashboard-verify-link` (each with `…-badge`, `data-tone` done|wait|todo); dialogs `dialog-train`, `dialog-rules` (`dialog-rules-list`, `dialog-rules-train`), `dialog-verify`; `dialog-close`
- Customer: `new-request-link` (Talk to AI), `stat-searches`, `stat-matches`, `stat-jobs`, `current-search`, `current-search-stage`, `request-link`, `dashboard-proposal-link`, `match-<rank>`, `requests-table`
- Tradesperson: `agent-state` (hidden, `data-status`), `agent-flag-<flag>` (hidden), `dashboard-train-link`, `stat-opportunities`, `stat-jobs`, `stat-score`, `dashboard-rules`
- Activity panel: `notifications-unread`, `notification-<kind>`, `notification-read`

## Added 2026-11-30

- Signed-in frame, small screens: `menu-open` (top bar), `menu-close` (inside the drawer)
- Verification documents: `document-kind-LICENSE` / `-INSURANCE` / `-OTHER` (replace the `document-kind` select), `document-category` (shown for licenses only), `document-file` (visually hidden input), `document-file-name`, `document-file-error`, `document-submit`; `documents-table` is now a list
- The training dialog no longer has `agent-panel`

## Added 2026-12-03 (landing page demo)

- `gold-demo` (the hero demo), `gold-demo-step-1` … `gold-demo-step-6` (jump to a step). The pause and replay buttons and the "Illustrative demo" label were removed on 2026-12-03.
- `home-steps`, `home-services` — the "3 Simple Steps" and "Popular Home Services" sections (rebuilt 2026-12-04 from design/Fixerity_Steps_Services_Wind); `home-foliage` (decorative wind foliage), `home-more-services` (button that shows the categories without a tile) and `home-more-services-panel`
- `home-why-projects` — the full-width "Why Choose Fixerity?" + "Real Projects, Real Results" section (design/Fixerity_Why_Choose_Projects_FullBleed, 2026-12-06); `home-projects-prev`, `home-projects-next` — its carousel arrows
- `home-testimonials-app` — the full-width "What Our Users Say" + "Get the Fixerity App" section (design/Fixerity_Testimonials_App_Card_Background_Update, 2026-12-06); the store badges are labels, not links
- `nav-menu-button`, `nav-menu` — the landing page header menu shown below 1000 px (SiteHeader `menu` prop); its links are `menu-register-customer`, `menu-register-shop`, `menu-login`, `menu-join`, `menu-dashboard`
- `home-how-it-works` — the combined "How Fixerity Works" + "Meet Your Fixerity AI" section (design/Fixerity_How_It_Works_V2_Native_Assets, 2026-12-06): native HTML with live text and a repeating animation; the "Get Started" and "Book Now" shapes in it are drawings, not controls. `home-hero-scene`, `home-hero-foliage` — the tree-and-house picture behind the left of the hero (from 1480 px wide)
- `audience-card-customer`, `audience-card-shop` — the two audience cards on the home page (rebuilt 2026-12-03 from design/Fixerity_Customer_Tradesperson_Gold_Cards; the buttons inside keep `home-register-customer` and `home-register-shop`)
