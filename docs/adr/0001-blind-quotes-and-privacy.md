# ADR 0001 — Blind quotes and buyer privacy

Status: accepted. Context: in bilateral GPU trading, a dealer who sees a
rival's price undercuts by a token amount, and a buyer who reveals exact
delivery location leaks negotiating power and site details.

Decision: dealers query only their own quote (enforced in the query, not
the UI); no rank, rival price, or rival identity is ever returned to a
dealer. Delivery city/street are private columns stripped from every
non-buyer view; dealers see delivery state only, which is enough to price
shipping and lead time.

Alternatives: open auction (rejected: invites undercutting and collusion
signalling); sealed-bid with post-award price disclosure (deferred: useful
for price discovery, but disclosure policy is a business decision).
Revisit when: settled-trade volume makes an anonymised post-award
disclosure safe against re-identification.
