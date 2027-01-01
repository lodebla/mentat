---- MODULE Riserva ----
EXTENDS Naturals, FiniteSets
CONSTANTS Items, Tabs, Chats
VARIABLES admitted, practiced, solved, administered, trial, question, pending, lock, emptied
vars == <<admitted, practiced, solved, administered, trial, question, pending, lock, emptied>>

(* Un obiettivo con domande pronte 1..admitted, nell'ordine in cui sono arrivate. Due schede, due chat dello stesso progetto.
   Ogni comando legge dentro la transazione (Begin) e scrive al commit (Commit); il blocco del progetto copre entrambi. *)

None == [item |-> 0, targeted |-> FALSE]
Idle == [kind |-> "none", chat |-> 0, item |-> 0, targeted |-> FALSE]

Init ==
    /\ admitted = 1 /\ practiced = {} /\ solved = {} /\ administered = {} /\ emptied = FALSE
    /\ trial = [c \in Chats |-> 0] /\ question = [c \in Chats |-> None]
    /\ pending = [t \in Tabs |-> Idle] /\ lock = 0

Ready == 1..admitted
Shown == {question[c].item : c \in Chats}
(* assessment_pool, senza le domande che una prova ha già usato. *)
Gradable == {i \in Ready : i \notin practiced /\ i \notin Shown /\ i \notin administered}
Reserved == {i \in Gradable : \A j \in Gradable : i <= j}
Trainable(chat) == {i \in Ready : i \notin administered /\ \A c \in Chats : c = chat \/ question[c].item # i}

Free(tab) == pending[tab] = Idle
Begin(tab, command) ==
    /\ Free(tab)
    /\ lock = 0
    /\ lock' = tab
    /\ pending' = [pending EXCEPT ![tab] = command]
    /\ UNCHANGED <<admitted, practiced, solved, administered, trial, question, emptied>>

Open(tab, chat, targeted) ==
    /\ question[chat] = None /\ trial[chat] = 0
    /\ \E i \in Trainable(chat) \ Reserved :
        Begin(tab, [kind |-> "open", chat |-> chat, item |-> i, targeted |-> targeted])

Answer(tab, chat) ==
    /\ question[chat] # None /\ trial[chat] = 0
    /\ Begin(tab, [kind |-> "answer", chat |-> chat, item |-> question[chat].item, targeted |-> question[chat].targeted])

Skip(tab, chat) ==
    /\ question[chat] # None
    /\ Begin(tab, [kind |-> "skip", chat |-> chat, item |-> question[chat].item, targeted |-> question[chat].targeted])

Start(tab, chat) ==
    /\ trial[chat] = 0 /\ ~question[chat].targeted
    /\ \E i \in Gradable : Begin(tab, [kind |-> "trial", chat |-> chat, item |-> i, targeted |-> FALSE])

Finish(chat) ==
    /\ lock = 0 /\ trial[chat] # 0
    /\ trial' = [trial EXCEPT ![chat] = 0]
    /\ UNCHANGED <<admitted, practiced, solved, administered, question, pending, lock, emptied>>

Prepare ==
    /\ lock = 0 /\ admitted < Items
    /\ admitted' = admitted + 1
    /\ UNCHANGED <<practiced, solved, administered, trial, question, pending, lock, emptied>>

CommitOpen(p) ==
    /\ question' = [question EXCEPT ![p.chat] = [item |-> p.item, targeted |-> p.targeted]]
    /\ practiced' = IF p.targeted THEN practiced \cup {p.item} ELSE practiced
    /\ emptied' = (emptied \/ (Gradable # {} /\ Gradable \ {p.item} = {}))
    /\ UNCHANGED <<solved, administered, trial>>

CommitAnswer(p) ==
    /\ question' = [question EXCEPT ![p.chat] = None]
    /\ practiced' = practiced \cup {p.item}
    /\ solved' = solved \cup {p.item}
    /\ UNCHANGED <<administered, trial, emptied>>

CommitSkip(p) ==
    /\ question' = [question EXCEPT ![p.chat] = None]
    /\ UNCHANGED <<practiced, solved, administered, trial, emptied>>

CommitTrial(p) ==
    /\ trial' = [trial EXCEPT ![p.chat] = p.item]
    /\ administered' = administered \cup {p.item}
    /\ UNCHANGED <<practiced, solved, question, emptied>>

Commit(tab) ==
    /\ pending[tab] # Idle
    /\ LET p == pending[tab] IN
        \/ p.kind = "open" /\ CommitOpen(p)
        \/ p.kind = "answer" /\ CommitAnswer(p)
        \/ p.kind = "skip" /\ CommitSkip(p)
        \/ p.kind = "trial" /\ CommitTrial(p)
    /\ pending' = [pending EXCEPT ![tab] = Idle] /\ lock' = 0
    /\ UNCHANGED admitted

Rollback(tab) ==
    /\ pending[tab] # Idle
    /\ pending' = [pending EXCEPT ![tab] = Idle] /\ lock' = 0
    /\ UNCHANGED <<admitted, practiced, solved, administered, trial, question, emptied>>

Next ==
    \/ Prepare
    \/ \E chat \in Chats : Finish(chat)
    \/ \E tab \in Tabs : Commit(tab) \/ Rollback(tab)
    \/ \E tab \in Tabs, chat \in Chats :
        \/ \E targeted \in BOOLEAN : Open(tab, chat, targeted)
        \/ Answer(tab, chat) \/ Skip(tab, chat) \/ Start(tab, chat)

(* Chi ha visto la soluzione in un allenamento non trova mai la stessa domanda in una prova valutata, né il contrario. *)
SolutionNeverGraded == solved \cap administered = {}
(* Un allenamento non consuma l'ultima domanda che può ancora dare un voto. *)
LastGradedKept == ~emptied
(* La stessa domanda non è insieme allenamento aperto e prova aperta. *)
NeverBoth == \A c, d \in Chats : trial[c] = 0 \/ question[d].item # trial[c]
====
