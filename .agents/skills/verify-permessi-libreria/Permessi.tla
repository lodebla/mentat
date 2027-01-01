---- MODULE Permessi ----
EXTENDS Naturals
CONSTANTS Bindings, MaxGrant
VARIABLES live, next, turn, sel, prompt, seen, proof, born, atCommit
vars == <<live, next, turn, sel, prompt, seen, proof, born, atCommit>>

(* Un permesso è il collegamento più il suo numero: ricreare lo stesso collegamento dà un permesso nuovo (grant_id).
   live[b] = 0 quando il materiale non è collegato. *)
Live == {<<b, live[b]>> : b \in {x \in Bindings : live[x] # 0}}

Init ==
    /\ live = [b \in Bindings |-> 0] /\ next = 1
    /\ turn = "idle" /\ sel = {} /\ prompt = {} /\ seen = {} /\ proof = {}
    /\ born = 1 /\ atCommit = {}

(* L'altra scheda collega e scollega in ogni momento. Togliere il materiale dalla libreria scollega anche qui. *)
Link(b) ==
    /\ live[b] = 0 /\ next <= MaxGrant
    /\ live' = [live EXCEPT ![b] = next]
    /\ next' = next + 1
    /\ UNCHANGED <<turn, sel, prompt, seen, proof, born, atCommit>>

Unlink(b) ==
    /\ live[b] # 0
    /\ live' = [live EXCEPT ![b] = 0]
    /\ UNCHANGED <<next, turn, sel, prompt, seen, proof, born, atCommit>>

(* Il turno sceglie i permessi attuali. Solo una parte entra nel primo messaggio. «Riprova» apre un turno nuovo. *)
Start ==
    /\ turn \in {"idle", "failed"}
    /\ turn' = "open" /\ sel' = Live /\ born' = next
    /\ \E p \in SUBSET Live : prompt' = p /\ seen' = p
    /\ proof' = {}
    /\ UNCHANGED <<live, next, atCommit>>

(* list_artifacts mostra al modello il resto della scelta fatta all'inizio, non i collegamenti nuovi. *)
Read ==
    /\ turn = "open"
    /\ seen' = sel
    /\ UNCHANGED <<live, next, turn, sel, prompt, proof, born, atCommit>>

(* Un ritentativo automatico butta i messaggi precedenti. Può solo restringere la scelta. *)
Resend ==
    /\ turn = "open"
    /\ sel' = sel \cap Live
    /\ \E p \in SUBSET (sel \cap Live) : prompt' = p /\ seen' = p
    /\ UNCHANGED <<live, next, turn, proof, born, atCommit>>

(* La risposta è salvata con i permessi mostrati. Il processo può fermarsi qui: la ripresa consegna la stessa risposta. *)
Answer ==
    /\ turn = "open"
    /\ turn' = "saved" /\ proof' = seen
    /\ UNCHANGED <<live, next, sel, prompt, seen, born, atCommit>>

(* Con i blocchi dei progetti presi: pubblica solo se ogni permesso mostrato vale ancora, altrimenti cancella la risposta. *)
Commit ==
    /\ turn = "saved"
    /\ IF \A g \in proof : g \in Live
       THEN turn' = "published" /\ atCommit' = Live
       ELSE turn' = "failed" /\ UNCHANGED atCommit
    /\ UNCHANGED <<live, next, sel, prompt, seen, proof, born>>

Next == Start \/ Read \/ Resend \/ Answer \/ Commit \/ \E b \in Bindings : Link(b) \/ Unlink(b)

(* In chat arriva solo una risposta scritta con permessi ancora validi, gli stessi e non un collegamento rifatto dopo. *)
OnlyLive == turn = "published" => seen \subseteq atCommit
(* Un turno non usa mai un collegamento nato dopo il suo inizio. *)
NoRenewal == turn = "open" => \A g \in sel : g[2] < born
====
