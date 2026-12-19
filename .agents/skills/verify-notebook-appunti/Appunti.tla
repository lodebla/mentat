------------------------------ MODULE Appunti ------------------------------
EXTENDS Naturals
CONSTANT MaxCommits
VARIABLES page, opened, owner, pending, commits, stale
vars == <<page, opened, owner, pending, commits, stale>>

Tabs == {1, 2}
Absent == [sourceId |-> 0, version |-> 0]
Idle == [action |-> "none", basis |-> 0]

\* A monitor, never a request parameter. A recreated file is a different
\* incarnation even if a future allocator accidentally reuses a version.
Generation == IF page = Absent THEN 0 ELSE commits + 1
Snapshot == [sourceId |-> page.sourceId, version |-> page.version, generation |-> Generation]

Init ==
    /\ page \in {Absent, [sourceId |-> 1, version |-> 1]}
    /\ commits = 0
    /\ opened = [t \in Tabs |-> Snapshot]
    /\ owner = 0 /\ pending = Idle /\ stale = FALSE

\* readNotebook or readNotebookDocument: a reader sees the last commit
\* even while the project row is locked by the other command.
Refresh(t) ==
    /\ commits < MaxCommits
    /\ t # owner /\ opened[t] # Snapshot
    /\ opened' = [opened EXCEPT ![t] = Snapshot]
    /\ UNCHANGED <<page, owner, pending, commits, stale>>

\* runCommand: SELECT ... FROM projects ... FOR UPDATE, until COMMIT/ROLLBACK.
LockProject(t) ==
    /\ commits < MaxCommits
    /\ owner = 0 /\ owner' = t
    /\ UNCHANGED <<page, opened, pending, commits, stale>>

Prepare(action, basis) ==
    /\ owner # 0 /\ pending = Idle
    /\ pending' = [action |-> action, basis |-> basis]
    /\ UNCHANGED <<page, opened, owner, commits, stale>>

\* applyChange: save compares the editor version, append reads the current
\* text under lock, remove checks the source and version in its DELETE.
Append == Prepare("append", Generation)
Save ==
    /\ owner # 0
    /\ opened[owner].version = page.version
    /\ Prepare("save", opened[owner].generation)
Remove ==
    /\ owner # 0 /\ page # Absent
    /\ opened[owner].sourceId = page.sourceId
    /\ opened[owner].version = page.version
    /\ Prepare("remove", opened[owner].generation)

\* persistDocument uses EXCLUDED.version (nextval); gaps are unobservable.
Commit ==
    /\ pending # Idle
    /\ stale' = (stale \/ pending.basis # Generation)
    /\ page' = IF pending.action = "remove" THEN Absent
               ELSE [sourceId |-> IF page = Absent THEN commits + 2 ELSE page.sourceId,
                     version |-> commits + 2]
    /\ commits' = commits + 1
    /\ owner' = 0 /\ pending' = Idle
    /\ UNCHANGED opened

Rollback ==
    /\ owner # 0 /\ owner' = 0 /\ pending' = Idle
    /\ UNCHANGED <<page, opened, commits, stale>>

Done == /\ commits = MaxCommits /\ UNCHANGED vars
Next == \/ \E t \in Tabs : Refresh(t)
        \/ \E t \in Tabs : LockProject(t)
        \/ Append
        \/ Save
        \/ Remove
        \/ Commit
        \/ Rollback
        \/ Done

NoStaleWrite == ~stale
=============================================================================
