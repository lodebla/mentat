-- LEARNQA: the learning projection now counts a review answered at least a day after its anchor as a delayed review (it can consolidate a
-- target) and orders pretest answers by the learner's answer. A cached projection written before keeps the old result until the next
-- evaluation of its project rewrites it. The cache is derived: every project's row goes, and the next reading computes it again from the
-- grants and the evidence. No other row changes.
DELETE FROM project_learning_cache;
