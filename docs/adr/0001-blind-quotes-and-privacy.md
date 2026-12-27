# ADR 0001 — Blind quotes and buyer privacy

Status: accepted. Context: in bilateral GPU trading, a dealer who sees a
rival's price undercuts by a token amount, and a buyer who reveals exact
delivery location leaks negotiating power and site details.

Decision: only invited dealers see a request at all, and each queries
only their own quote (enforced in SQL, not the UI). Quotes are
anonymised to the creator pre-award ("Quote 1", …; opaque aliases, no
dealer id/name in any payload); only the winner is named after award,
to the trade parties, and losers learn only their own rank. Delivery
city/street are creator-only pre-award; bidders see country +
region/state only, enough to price shipping and lead time. The owner
dashboard is the one exempt view, to police collusion.

Alternatives: open auction (rejected: invites undercutting and collusion
signalling); sealed-bid with post-award price disclosure (deferred:
disclosure policy is a business decision). Revisit when: settled-trade
volume makes anonymised disclosure safe against re-identification.
