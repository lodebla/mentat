---- MODULE Pretest ----
EXTENDS Naturals
CONSTANTS Tabs, MaxRuns, MaxQuestions
VARIABLES choice, run, view, effect
vars == <<choice, run, view, effect>>

(* run.id conta i tentativi, 0 prima del primo. run.asked conta le domande del tentativo: identifica anche l'ultima domanda comparsa.
   Ogni scheda agisce su ciò che mostra (view), che può essere vecchio. Il server esegue un comando per volta. *)
NoRun == [id |-> 0, running |-> FALSE, asked |-> 0, open |-> FALSE]
NoEffect == [kind |-> "none", seen |-> <<0, 0>>, actual |-> <<0, 0>>]

Init ==
    /\ choice = "none" /\ run = NoRun /\ effect = NoEffect
    /\ view = [t \in Tabs |-> [choice |-> "none", run |-> NoRun]]

Refresh(t) ==
    /\ view' = [view EXCEPT ![t] = [choice |-> choice, run |-> run]]
    /\ UNCHANGED <<choice, run, effect>>

Skip(t) ==
    /\ view[t].choice = "none"
    /\ choice = "none"
    /\ choice' = "skip"
    /\ effect' = [kind |-> "skip", seen |-> <<view[t].run.id, 0>>, actual |-> <<run.id, 0>>]
    /\ UNCHANGED <<run, view>>

(* restartAfter: l'ultimo tentativo concluso, altrimenti la scelta «skip». *)
Before(c, r) == IF r.id > 0 THEN <<r.id, 0>> ELSE <<0, IF c = "skip" THEN 1 ELSE 0>>
Start(t) ==
    /\ ~view[t].run.running
    /\ ~run.running /\ run.id < MaxRuns
    /\ Before(view[t].choice, view[t].run) = Before(choice, run)
    /\ choice' = IF choice = "none" THEN "start" ELSE choice
    /\ run' = [id |-> run.id + 1, running |-> TRUE, asked |-> 1, open |-> TRUE]
    /\ effect' = [kind |-> "start", seen |-> Before(view[t].choice, view[t].run), actual |-> Before(choice, run)]
    /\ UNCHANGED view

Ask(t) ==
    /\ view[t].run.running /\ ~view[t].run.open
    /\ run.running /\ ~run.open
    /\ view[t].run.id = run.id
    /\ view[t].run.asked = run.asked
    /\ run.asked < MaxQuestions
    /\ run' = [run EXCEPT !.asked = @ + 1, !.open = TRUE]
    /\ effect' = [kind |-> "next", seen |-> <<view[t].run.id, view[t].run.asked>>, actual |-> <<run.id, run.asked>>]
    /\ UNCHANGED <<choice, view>>

Stop(t) ==
    /\ view[t].run.running
    /\ run.running
    /\ view[t].run.id = run.id \* stop
    /\ run' = [run EXCEPT !.running = FALSE, !.open = FALSE]
    /\ effect' = [kind |-> "stop", seen |-> <<view[t].run.id, 0>>, actual |-> <<run.id, 0>>]
    /\ UNCHANGED <<choice, view>>

(* La valutazione chiude la domanda; dopo l'ultima il tentativo si conclude da sé. *)
Evaluate ==
    /\ run.running /\ run.open
    /\ run' = [run EXCEPT !.open = FALSE, !.running = run.asked < MaxQuestions]
    /\ UNCHANGED <<choice, view, effect>>

Next == Evaluate \/ \E t \in Tabs : Refresh(t) \/ Skip(t) \/ Start(t) \/ Ask(t) \/ Stop(t)

(* Un comando ha effetto solo sul tentativo, sulla domanda e sulla scelta che la scheda mostrava. *)
ActsOnSeen == effect.seen = effect.actual
====
