import { useCallback, useEffect, useMemo, useState } from "react";
import { supabase } from "../lib/supabase";
import { useAuth } from "../context/AuthContext";
import { useStreak } from "../context/StreakContext";
import { friendlyError } from "../lib/messages";
import { logEvent } from "../lib/analytics";
import type {
  Milestone,
  Resource,
  RoadmapStep,
  Skill,
  Stage,
  StepStatus,
  UserMilestone,
  UserProgress,
} from "../lib/types";

export interface RoadmapData {
  skill: Skill | null;
  steps: RoadmapStep[];
  stages: Stage[];
  resourcesByStep: Record<string, Resource[]>;
  milestones: Milestone[];
  progressByStep: Record<string, UserProgress>;
  achievedMilestones: Record<string, UserMilestone>;
  loading: boolean;
  error: string | null;
  setStepStatus: (stepId: string, status: StepStatus) => Promise<void>;
  /** Marks a milestone's project done (DB verifies it's unlocked). */
  completeMilestone: (milestoneId: string) => Promise<boolean>;
  doneCount: number;
  totalCount: number;
  progressPercent: number;
  nextStep: RoadmapStep | null;
  nextMilestone: Milestone | null;
}

export function useRoadmap(): RoadmapData {
  const { user, profile } = useAuth();
  const { checkAfterAction } = useStreak();
  const skillId = profile?.current_skill_id ?? null;
  const profileLoaded = profile !== null;

  const [skill, setSkill] = useState<Skill | null>(null);
  const [steps, setSteps] = useState<RoadmapStep[]>([]);
  const [stages, setStages] = useState<Stage[]>([]);
  const [resources, setResources] = useState<Resource[]>([]);
  const [milestones, setMilestones] = useState<Milestone[]>([]);
  const [progress, setProgress] = useState<UserProgress[]>([]);
  const [achieved, setAchieved] = useState<UserMilestone[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!user) {
      setLoading(false);
      return;
    }
    // Right after sign-in the profile loads in the background; until it arrives
    // we can't know the current skill. Stay in the loading state instead of
    // flashing an empty dashboard and then reloading once the skill appears.
    if (!profileLoaded) {
      setLoading(true);
      return;
    }
    if (!skillId) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setError(null);

    (async () => {
      try {
        const [skillRes, stepsRes, stagesRes, milestonesRes, progressRes, achievedRes] =
          await Promise.all([
            supabase.from("skills").select("*").eq("id", skillId).single(),
            supabase
              .from("roadmap_steps")
              .select("*")
              .eq("skill_id", skillId)
              .order("order_index"),
            supabase
              .from("stages")
              .select("*")
              .eq("skill_id", skillId)
              .order("order_index"),
            supabase
              .from("milestones")
              .select("*")
              .eq("skill_id", skillId)
              .order("order_index"),
            supabase.from("user_progress").select("*").eq("user_id", user.id),
            supabase.from("user_milestones").select("*").eq("user_id", user.id),
          ]);

        const firstError =
          skillRes.error ?? stepsRes.error ?? milestonesRes.error ??
          progressRes.error ?? achievedRes.error;
        if (firstError) throw firstError;
        // Stages are additive (migration 0006) — tolerate their absence.
        if (stagesRes.error) console.error(stagesRes.error);

        const stepList = (stepsRes.data ?? []) as RoadmapStep[];
        const stepIds = stepList.map((s) => s.id);
        const resourcesRes = stepIds.length
          ? await supabase.from("resources").select("*").in("step_id", stepIds)
          : { data: [], error: null };
        if (resourcesRes.error) throw resourcesRes.error;

        if (!active) return;
        setSkill(skillRes.data as Skill);
        setSteps(stepList);
        setStages((stagesRes.data ?? []) as Stage[]);
        setMilestones((milestonesRes.data ?? []) as Milestone[]);
        setProgress((progressRes.data ?? []) as UserProgress[]);
        setAchieved((achievedRes.data ?? []) as UserMilestone[]);
        setResources((resourcesRes.data ?? []) as Resource[]);
      } catch (e) {
        if (active) {
          setError(friendlyError(e, "Couldn't load your roadmap. Refresh to try again."));
        }
      } finally {
        if (active) setLoading(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [user, profileLoaded, skillId]);

  const progressByStep = useMemo(() => {
    const map: Record<string, UserProgress> = {};
    for (const p of progress) map[p.step_id] = p;
    return map;
  }, [progress]);

  const achievedMilestones = useMemo(() => {
    const map: Record<string, UserMilestone> = {};
    for (const m of achieved) map[m.milestone_id] = m;
    return map;
  }, [achieved]);

  const resourcesByStep = useMemo(() => {
    const map: Record<string, Resource[]> = {};
    for (const r of resources) (map[r.step_id] ??= []).push(r);
    return map;
  }, [resources]);

  /**
   * Milestones are completed by the user marking the project done (see
   * completeMilestone) — but they are still REVOKED automatically here if a
   * prerequisite step is unchecked, so the leaderboard can't hold stale wins.
   */
  const syncMilestones = useCallback(
    async (nextProgress: UserProgress[]) => {
      if (!user) return;
      const doneIds = new Set(
        nextProgress.filter((p) => p.status === "done").map((p) => p.step_id),
      );
      const orderById: Record<string, number> = {};
      for (const s of steps) orderById[s.id] = s.order_index;

      const stillUnlocked = (m: Milestone) => {
        const anchorOrder = orderById[m.after_step_id];
        if (anchorOrder === undefined) return false;
        return steps
          .filter((s) => s.order_index <= anchorOrder)
          .every((s) => doneIds.has(s.id));
      };

      const toRemove = milestones.filter(
        (m) => !stillUnlocked(m) && achievedMilestones[m.id],
      );
      if (toRemove.length) {
        const ids = toRemove.map((m) => m.id);
        await supabase
          .from("user_milestones")
          .delete()
          .eq("user_id", user.id)
          .in("milestone_id", ids);
        setAchieved((prev) => prev.filter((a) => !ids.includes(a.milestone_id)));
      }
    },
    [user, steps, milestones, achievedMilestones],
  );

  /**
   * Mark a milestone's project as done. The insert policy re-verifies in the
   * database that every prerequisite step is completed (milestone_unlocked),
   * so this can't be spoofed from the console.
   */
  const completeMilestone = useCallback(
    async (milestoneId: string): Promise<boolean> => {
      if (!user) return false;
      const { data, error: insertError } = await supabase
        .from("user_milestones")
        .insert({ user_id: user.id, milestone_id: milestoneId })
        .select()
        .single();
      if (insertError) {
        console.error(insertError);
        return false;
      }
      setAchieved((prev) => [
        ...prev.filter((a) => a.milestone_id !== milestoneId),
        data as UserMilestone,
      ]);
      logEvent("milestone_completed", { milestone_id: milestoneId });
      void checkAfterAction();
      return true;
    },
    [user, checkAfterAction],
  );

  const setStepStatus = useCallback(
    async (stepId: string, status: StepStatus) => {
      if (!user) return;
      const completed_at = status === "done" ? new Date().toISOString() : null;

      // Optimistic update.
      const optimistic: UserProgress = progressByStep[stepId]
        ? { ...progressByStep[stepId], status, completed_at }
        : {
            id: `optimistic-${stepId}`,
            user_id: user.id,
            step_id: stepId,
            status,
            completed_at,
          };
      const nextProgress = [
        ...progress.filter((p) => p.step_id !== stepId),
        optimistic,
      ];
      setProgress(nextProgress);

      const { data, error: upsertError } = await supabase
        .from("user_progress")
        .upsert(
          { user_id: user.id, step_id: stepId, status, completed_at },
          { onConflict: "user_id,step_id" },
        )
        .select()
        .single();

      if (upsertError) {
        // Roll back.
        console.error(upsertError);
        setProgress(progress);
        setError("Couldn't save your progress. Check your connection and try again.");
        return;
      }
      setError(null);
      if (status === "done") {
        logEvent("step_completed", { step_id: stepId });
        void checkAfterAction();
      }
      const confirmed = [
        ...progress.filter((p) => p.step_id !== stepId),
        data as UserProgress,
      ];
      setProgress(confirmed);
      await syncMilestones(confirmed);
    },
    [user, progress, progressByStep, syncMilestones, checkAfterAction],
  );

  const doneCount = useMemo(
    () =>
      steps.filter((s) => progressByStep[s.id]?.status === "done").length,
    [steps, progressByStep],
  );
  const totalCount = steps.length;
  const progressPercent = totalCount
    ? Math.round((doneCount / totalCount) * 100)
    : 0;

  const nextStep = useMemo(
    () => steps.find((s) => progressByStep[s.id]?.status !== "done") ?? null,
    [steps, progressByStep],
  );

  const nextMilestone = useMemo(
    () => milestones.find((m) => !achievedMilestones[m.id]) ?? null,
    [milestones, achievedMilestones],
  );

  return {
    skill,
    steps,
    stages,
    resourcesByStep,
    milestones,
    progressByStep,
    achievedMilestones,
    loading,
    error,
    setStepStatus,
    completeMilestone,
    doneCount,
    totalCount,
    progressPercent,
    nextStep,
    nextMilestone,
  };
}
