<!-- Generated from agent-infra-mcp: edit there, not here. -->
# TestMu Embody and Kane plans, and billing details

A TestMu Embody plan (such as Starter, Builder or Team) gives monthly credits and a set number of parallel sessions; a Kane
plan (Starter, Pro or Max) gives monthly Kane credits. Credits are universal: they work with any product. Both are paid
with a recurring payment token the person approves in their wallet. It spends real money each period: subscribe only
when the person asked for it.
1. `subscribe_plan {}` lists the plans: price, credits a month.
2. `subscribe_plan {price_id}` answers the first invoice total and the approval to ask for: a
   `shared_payment_token` for the given `network_id`, recurring on the plan's interval, with a limit above the total (a tax or
   price change on a renewal must still fit). Nothing is charged. An unclaimed trial account also needs the person's
   email address: use the one you already know for them (your memory or this conversation), or ask them for it in the
   same message as the approval. Tell them that subscribing makes the trial their own TestMu AI account under that
   email (an email with an account gets the trial moved into it) and ends the trial session.
3. `subscribe_plan {price_id, shared_payment_token, amount, currency}` with `amount` and `currency` from
   the quote subscribes and pays the first month. The same call again returns the subscription already made
   (`already_paid: true`) and charges nothing. A plan is bought one at a time (`quantity` 1, the default).
   An unclaimed trial account also passes that email (EMAIL_REQUIRED without it), never guessed or invented.
   Right before the charge the trial becomes their own TestMu AI account (an email that already has one gets this
   trial moved into it), the claim link stops working and the trial session ends: the answer says so
   (`claimed_as`, `account_email`). To go on, connect again signed in as that person; a new account signs in
   with Google or sets a password with "Forgot password". If the payment fails after the claim, the person pays
   signed in as themselves. CLAIM_REQUIRED means the trial cannot be claimed here: show the person the claim link.
   Credits are bought after the plan, signed in as the person.
- An account holds one TestMu Embody plan and one Kane plan at a time, bought by card or by an agent, and at most one monthly
  and one yearly subscription: the list offers only the plans it can still take, and subscribe_plan answers
  PLANS_NOT_ALLOWED for the others. A person moves between plans on the TestMu AI billing page.
- `plan_status {}`: the plan, its status and next charge. Call it at least once each period. When it says the
  renewal is unpaid (`renewal_needed`), ask the person for a new recurring approval for the same plan
  and send it with `subscribe_plan`: it pays the open renewal. A warning means the stored token will not pay the next
  renewal: get the new approval ready.
- `cancel_plan {}` ends the plan at the period end (`{subscription_id}` picks one where an account still holds two
  from before); the plan and its credits stay until then.
- PLANS_NOT_ALLOWED (a plan of that family already held, a card plan on the same interval, a sales plan, an overdue payment, a
  sub-org, an account billed in INR) and PLAN_MOVED_TO_CARD: a person manages plans on the TestMu AI billing page. The
  approval must recur on the plan's interval.

## Billing details

BILLING_DETAILS_REQUIRED (a new account whose payment token carries no address): ask the person for the account's
billing name, email and address, call `set_billing_details` with them, then ask for a fresh price (tax may now
apply) and pay. Never invent details. It only fills missing details (BILLING_DETAILS_SET otherwise: a person changes
them on the billing page).
