---- MODULE Turni ----
EXTENDS Naturals
CONSTANTS Tabs, MaxTurns, MaxQueue
VARIABLES last, queued, view, effect, retries
vars == <<last, queued, view, effect, retries>>

(* last è l'ultimo turno della chat. parent è il turno fallito che questo turno ripete, 0 altrimenti.
   Ogni scheda agisce su ciò che mostra (view), che può essere vecchio. Il server esegue un comando per volta. *)
NoTurn == [id |-> 0, st |-> "none", parent |-> 0]
Open(id, parent) == [id |-> id, st |-> "open", parent |-> parent]

Init ==
    /\ last = NoTurn /\ queued = 0
    /\ view = [t \in Tabs |-> NoTurn]
    /\ effect = [seen |-> 0, actual |-> 0]
    /\ retries = [i \in 1..MaxTurns |-> 0]

Refresh(t) ==
    /\ view' = [view EXCEPT ![t] = last]
    /\ UNCHANGED <<last, queued, effect, retries>>

(* Un messaggio aspetta il turno aperto, altrimenti ne apre uno. Una scelta «Riformula» in coda divide la presa: il turno prende
   almeno il primo messaggio, non sempre tutti. *)
Send ==
    /\ \/ /\ last.st = "open" /\ queued < MaxQueue
          /\ queued' = queued + 1
          /\ UNCHANGED last
       \/ /\ last.st # "open" /\ last.id < MaxTurns
          /\ last' = Open(last.id + 1, 0)
          /\ \E taken \in 1..(queued + 1) : queued' = queued + 1 - taken
    /\ UNCHANGED <<view, effect, retries>>

(* failedTurnId: il turno fallito che la scheda mostrava. Se un'altra scheda lo ripete già, la ricevuta è la stessa e nulla cambia. *)
Retry(t) ==
    /\ view[t].st = "failed"
    /\ last.st = "failed" /\ last.id < MaxTurns
    /\ view[t].id = last.id \* retry
    /\ last' = Open(last.id + 1, last.id)
    /\ \E taken \in 0..queued : queued' = queued - taken
    /\ effect' = [seen |-> view[t].id, actual |-> last.id]
    /\ retries' = [retries EXCEPT ![last.id] = @ + 1]
    /\ UNCHANGED view

(* Chi chiude un turno senza errore consegna la coda a un turno nuovo nella stessa transazione. *)
Close(st) ==
    IF queued > 0
    THEN /\ last.id < MaxTurns
         /\ last' = Open(last.id + 1, 0)
         /\ \E taken \in 1..queued : queued' = queued - taken
    ELSE /\ last' = [last EXCEPT !.st = st]
         /\ UNCHANGED queued

Stop(t) ==
    /\ view[t].st = "open"
    /\ last.st = "open"
    /\ view[t].id = last.id \* stop
    /\ Close("stopped")
    /\ effect' = [seen |-> view[t].id, actual |-> last.id]
    /\ UNCHANGED <<view, retries>>

Finish ==
    /\ last.st = "open"
    /\ Close("done")
    /\ UNCHANGED <<view, effect, retries>>

(* Dopo un errore la coda aspetta: «Riprova» o un nuovo messaggio la consegna. *)
Fail ==
    /\ last.st = "open"
    /\ last' = [last EXCEPT !.st = "failed"]
    /\ UNCHANGED <<queued, view, effect, retries>>

Next == Send \/ Finish \/ Fail \/ \E t \in Tabs : Refresh(t) \/ Retry(t) \/ Stop(t)

(* «Ferma» e «Riprova» agiscono solo sulla risposta che la scheda mostrava. *)
ActsOnSeen == effect.seen = effect.actual
(* Una risposta fallita si ripete una volta sola: il tentativo nuovo ha il suo esito e il suo «Riprova». *)
RetriedOnce == \A i \in 1..MaxTurns : retries[i] <= 1
(* Un messaggio non resta in coda senza una risposta aperta o un errore visibile. *)
QueueMoves == queued > 0 => last.st \in {"open", "failed"}
====
