---- MODULE Risposta ----
EXTENDS Naturals
CONSTANTS Procs, Tabs, MaxAttempts, MaxWakes
VARIABLES cur, st, active, up, lock, proc, sent, shown, retries, leaked, wakes
vars == <<cur, st, active, up, lock, proc, sent, shown, retries, leaked, wakes>>

(* cur è l’ultimo tentativo della contestazione, st il suo stato. I tentativi precedenti sono tutti falliti.
   Ogni processo web ha letto lo stato (seen) quando ha trovato la richiesta, e può agire molto dopo.
   Il blocco è per tentativo e dura per tutta la chiamata al fornitore. *)
Idle == [pc |-> "idle", src |-> "none", att |-> 0, seen |-> "none"]
Attempts == 1..MaxAttempts
OpenReply == st \in {"pending", "running", "held"}
Arrived(src, a, s) == [pc |-> "arrived", src |-> src, att |-> a, seen |-> s]

Init ==
    /\ cur = 1 /\ st = "pending" /\ active = TRUE /\ up = TRUE
    /\ lock = [a \in Attempts |-> FALSE]
    /\ proc = [p \in Procs |-> IF p = 1 THEN Arrived("command", 1, "pending") ELSE Idle]
    /\ sent = [a \in Attempts |-> 0]
    /\ shown = [t \in Tabs |-> 0]
    /\ retries = [a \in Attempts |-> 0]
    /\ leaked = FALSE /\ wakes = 0

(* Lo stesso comando ripetuto trova la stessa richiesta. *)
Replay(p) ==
    /\ up /\ active /\ OpenReply /\ wakes < MaxWakes
    /\ proc[p].pc = "idle"
    /\ proc' = [proc EXCEPT ![p] = Arrived("command", cur, st)]
    /\ wakes' = wakes + 1
    /\ UNCHANGED <<cur, st, active, up, lock, sent, shown, retries, leaked>>

(* Una risposta trattenuta si pubblica senza blocco e senza chiamate. *)
Release(p) ==
    /\ proc[p].pc = "arrived" /\ proc[p].seen = "held"
    /\ st' = IF active /\ cur = proc[p].att /\ st = "held" THEN "answered" ELSE st
    /\ proc' = [proc EXCEPT ![p] = Idle]
    /\ UNCHANGED <<cur, active, up, lock, sent, shown, retries, leaked, wakes>>

(* Il comando rinuncia se un altro possiede il tentativo. La ripresa aspetta: può essere l’ultimo risveglio. *)
Take(p) ==
    /\ proc[p].pc = "arrived" /\ proc[p].seen # "held"
    /\ \/ /\ ~lock[proc[p].att]
          /\ lock' = [lock EXCEPT ![proc[p].att] = TRUE]
          /\ proc' = [proc EXCEPT ![p].pc = "own"]
       \/ /\ lock[proc[p].att]
          /\ proc[p].src = "command" \* wait
          /\ proc' = [proc EXCEPT ![p] = Idle]
          /\ UNCHANGED lock
    /\ UNCHANGED <<cur, st, active, up, sent, shown, retries, leaked, wakes>>

(* Inizio: con l’account sospeso non cambia nulla. Solo una richiesta mai iniziata chiama il fornitore.
   Una iniziata senza proprietario può essere già arrivata al fornitore: si chiude, non si ripete. *)
Start(p) ==
    /\ proc[p].pc = "own"
    /\ \/ /\ ~active
          /\ proc' = [proc EXCEPT ![p].pc = "leaving"]
          /\ UNCHANGED st
       \/ /\ active /\ proc[p].seen = "pending"
          /\ cur = proc[p].att /\ st = "pending" \* claim
          /\ st' = "running"
          /\ proc' = [proc EXCEPT ![p].pc = "calling"]
       \/ /\ active
          /\ st' = IF cur = proc[p].att /\ st \in {"pending", "running"} THEN "failed" ELSE st
          /\ proc' = [proc EXCEPT ![p].pc = "leaving"]
    /\ UNCHANGED <<cur, active, up, lock, sent, shown, retries, leaked, wakes>>

Call(p) ==
    /\ proc[p].pc = "calling"
    /\ sent' = [sent EXCEPT ![proc[p].att] = @ + 1]
    /\ proc' = [proc EXCEPT ![p].pc = "returned"]
    /\ UNCHANGED <<cur, st, active, up, lock, shown, retries, leaked, wakes>>

(* La risposta arrivata durante una sospensione resta trattenuta. *)
Finish(p) ==
    /\ proc[p].pc = "returned"
    /\ \/ /\ cur = proc[p].att /\ st = "running"
          /\ st' = IF active THEN "answered" ELSE "held"
          /\ leaked' = (leaked \/ (~active /\ st' = "answered"))
       \/ /\ st' = IF cur = proc[p].att /\ st = "running" THEN "failed" ELSE st
          /\ UNCHANGED leaked
    /\ proc' = [proc EXCEPT ![p].pc = "leaving"]
    /\ UNCHANGED <<cur, active, up, lock, sent, shown, retries, wakes>>

Leave(p) ==
    /\ proc[p].pc = "leaving"
    /\ lock' = [lock EXCEPT ![proc[p].att] = FALSE]
    /\ proc' = [proc EXCEPT ![p] = Idle]
    /\ UNCHANGED <<cur, st, active, up, sent, shown, retries, leaked, wakes>>

Suspend ==
    /\ active /\ active' = FALSE
    /\ UNCHANGED <<cur, st, up, lock, proc, sent, shown, retries, leaked, wakes>>

(* La riattivazione cerca le richieste aperte. *)
Reactivate(p) ==
    /\ up /\ ~active /\ wakes < MaxWakes /\ proc[p].pc = "idle"
    /\ active' = TRUE /\ wakes' = wakes + 1
    /\ proc' = IF OpenReply THEN [proc EXCEPT ![p] = Arrived("recovery", cur, st)] ELSE proc
    /\ UNCHANGED <<cur, st, up, lock, sent, shown, retries, leaked>>

Crash ==
    /\ up /\ up' = FALSE
    /\ proc' = [p \in Procs |-> Idle]
    /\ lock' = [a \in Attempts |-> FALSE]
    /\ UNCHANGED <<cur, st, active, sent, shown, retries, leaked, wakes>>

Restart(p) ==
    /\ ~up /\ up' = TRUE /\ wakes < MaxWakes /\ wakes' = wakes + 1
    /\ proc' = IF active /\ OpenReply THEN [proc EXCEPT ![p] = Arrived("recovery", cur, st)] ELSE proc
    /\ UNCHANGED <<cur, st, active, lock, sent, shown, retries, leaked>>

Refresh(t) ==
    /\ shown' = [shown EXCEPT ![t] = IF st = "failed" THEN cur ELSE 0]
    /\ UNCHANGED <<cur, st, active, up, lock, proc, sent, retries, leaked, wakes>>

(* «Richiedi di nuovo la spiegazione»: replyId è il tentativo fallito che la scheda mostrava. *)
Retry(t, p) ==
    /\ up /\ active /\ shown[t] # 0 /\ st = "failed" /\ cur < MaxAttempts
    /\ shown[t] = cur \* replyId
    /\ proc[p].pc = "idle"
    /\ cur' = cur + 1 /\ st' = "pending"
    /\ retries' = [retries EXCEPT ![shown[t]] = @ + 1]
    /\ proc' = [proc EXCEPT ![p] = Arrived("command", cur + 1, "pending")]
    /\ UNCHANGED <<active, up, lock, sent, shown, leaked, wakes>>

Next ==
    \/ Suspend \/ Crash
    \/ \E p \in Procs : Replay(p) \/ Release(p) \/ Take(p) \/ Start(p) \/ Call(p) \/ Finish(p) \/ Leave(p) \/ Reactivate(p) \/ Restart(p)
    \/ \E t \in Tabs : Refresh(t) \/ \E p \in Procs : Retry(t, p)

(* Un tentativo chiama il fornitore al massimo una volta, anche dopo un arresto. *)
PaidOnce == \A a \in Attempts : sent[a] <= 1
(* Nessuna risposta compare mentre l’account è sospeso. *)
NothingWhileSuspended == ~leaked
(* Da un errore nasce un solo tentativo nuovo, anche con due schede. *)
RetriedOnce == \A a \in Attempts : retries[a] <= 1
(* Con il server acceso e l’account attivo, «Il Tutor sta preparando la spiegazione» ha sempre un processo che la conclude. *)
NoStrandedReply == (up /\ active /\ OpenReply) => \E p \in Procs : proc[p].pc # "idle" /\ proc[p].att = cur
====
