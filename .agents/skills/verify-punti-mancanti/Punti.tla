---- MODULE Punti ----
EXTENDS Naturals, FiniteSets
CONSTANTS Items, Points
VARIABLES asked, open, last, met, told, answered, owes, passed
vars == <<asked, open, last, met, told, answered, owes, passed>>

(* asked: i punti che la domanda chiede davvero. Gli altri stanno solo nella correzione privata.
   met: i punti che il voto riconosce nell'ultima prova e nei suoi completamenti. told: quelli che chi studia ha dato davvero. passed: come è stato raggiunto l'ultimo superamento.
   Una prova per volta, perché l'obiettivo ha al massimo una prova aperta. *)
None == [kind |-> "none", item |-> 0, ask |-> {}]
Init ==
    /\ asked \in [Items -> {s \in SUBSET Points : Cardinality(s) >= 2}]
    /\ open = None /\ last = [kind |-> "none", item |-> 0]
    /\ met = {} /\ told = {} /\ answered = {} /\ owes = FALSE /\ passed = "none"

Missing == IF last.kind = "partial" THEN asked[last.item] \ met ELSE {}

New(i) ==
    /\ open = None /\ Missing = {}
    /\ i \notin answered
    /\ open' = [kind |-> "new", item |-> i, ask |-> asked[i]]
    /\ UNCHANGED <<asked, last, met, told, answered, owes, passed>>

Complete ==
    /\ open = None /\ Missing # {}
    /\ open' = [kind |-> "complete", item |-> last.item, ask |-> Missing]
    /\ UNCHANGED <<asked, last, met, told, answered, owes, passed>>

(* Un ripasso può riusare una domanda già vista. Chiede sempre tutto. *)
Review(i) ==
    /\ open = None /\ owes /\ i \in answered
    /\ open' = [kind |-> "review", item |-> i, ask |-> asked[i]]
    /\ UNCHANGED <<asked, last, met, told, answered, owes, passed>>

Counted(i) == asked[i]
Grade(i, points) ==
    IF Counted(i) \subseteq points THEN "pass"
    ELSE IF 2 * Cardinality(points) >= Cardinality(Counted(i)) THEN "partial" ELSE "fail"

Answer(said) ==
    LET now == IF open.kind = "complete" THEN met \cup said ELSE said
        kind == Grade(open.item, now)
    IN
    /\ open # None /\ said \subseteq open.ask
    /\ met' = now
    /\ told' = IF open.kind = "complete" THEN told \cup said ELSE said
    /\ last' = [kind |-> kind, item |-> open.item]
    /\ answered' = answered \cup {open.item}
    /\ owes' = IF kind = "pass" THEN open.kind = "complete" ELSE owes
    /\ passed' = IF kind = "pass" THEN open.kind ELSE passed
    /\ open' = None
    /\ UNCHANGED asked

DontKnow ==
    /\ open # None
    /\ last' = [kind |-> "unknown", item |-> open.item]
    /\ answered' = answered \cup {open.item}
    /\ met' = {} /\ told' = {} /\ open' = None
    /\ UNCHANGED <<asked, owes, passed>>

Next == Complete \/ DontKnow \/ (\E i \in Items : New(i) \/ Review(i)) \/ (\E said \in SUBSET Points : Answer(said))

(* Una domanda già risposta non torna come esercizio nuovo. *)
NoCopy == open.kind = "new" => open.item \notin answered
(* Dopo «In parte» si chiede almeno un punto, e mai uno già riconosciuto. *)
OnlyMissing == open.kind = "complete" => open.ask # {} /\ open.ask \cap met = {}
(* Un punto già riconosciuto non si perde completando gli altri. *)
Kept == told \subseteq met
(* Il voto dipende soltanto da ciò che la domanda chiede: superato se e solo se tutti quei punti ci sono. *)
Honest == last.kind \in {"pass", "partial", "fail"} => (last.kind = "pass" <=> asked[last.item] \subseteq met)
(* Un superamento raggiunto a pezzi deve una prova intera. *)
WholeReview == passed = "complete" => owes
====
