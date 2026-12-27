"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
	PomodoroSession,
	PomodoroSessionType,
	PomodoroSettings,
	PomodoroStats,
} from "../types";
import {
	DEFAULT_SETTINGS,
	DEFAULT_STATS,
	getTotalDuration,
	SCHEDULE,
	type ScheduleStep,
} from "../pomodoro-constants";
import { playNotificationSound } from "../sound-player";
import { useLocalStorage } from "./useLocalStorage";
import { useNotifications } from "./useNotifications";

const PROGRESS_KEY = "pomodoro-progress-v2";

type TimerProgress = {
	stepId: number;
	duration: number;
	remainingMs: number;
};

export type UsePomodoroTimerResult = {
	settings: PomodoroSettings;
	setSettings: (
		value: PomodoroSettings | ((prev: PomodoroSettings) => PomodoroSettings),
	) => void;
	stats: PomodoroStats;
	setStats: (
		value: PomodoroStats | ((prev: PomodoroStats) => PomodoroStats),
	) => void;
	sessions: PomodoroSession[];
	setSessions: (
		value: PomodoroSession[] | ((prev: PomodoroSession[]) => PomodoroSession[]),
	) => void;

	currentStepIndex: number;
	setCurrentStepIndex: (value: number | ((prev: number) => number)) => void;
	customSchedule: ScheduleStep[];
	setCustomSchedule: (
		value: ScheduleStep[] | ((prev: ScheduleStep[]) => ScheduleStep[]),
	) => void;
	timeLeft: number;
	setTimeLeft: (value: number | ((prev: number) => number)) => void;
	isActive: boolean;
	setIsActive: (value: boolean | ((prev: boolean) => boolean)) => void;
	isFinished: boolean;

	currentStep: ScheduleStep;
	totalDuration: number;
	start: () => void;
	pause: () => void;
	reset: () => void;
	goToNext: () => void;
	skipToNext: () => void;
	updateSchedule: (index: number, updates: Partial<ScheduleStep>) => void;
	addStep: (id: number) => void;
	removeStep: (index: number) => void;
};

/**
 * Single source of truth for the Pomodoro timer state machine. Encapsulates
 * the requestAnimationFrame tick loop, step transitions, and persistence
 * (localStorage for settings/stats/sessions, sessionStorage for the current
 * step and remaining time).
 */
export function usePomodoroTimer(): UsePomodoroTimerResult {
	const [settings, setSettings] = useLocalStorage(
		"pomodoro-settings",
		DEFAULT_SETTINGS,
	);
	const [stats, setStats] = useLocalStorage("pomodoro-stats", DEFAULT_STATS);
	const [sessions, setSessions] = useLocalStorage<PomodoroSession[]>(
		"pomodoro-sessions",
		[],
	);

	const [currentStepIndex, setCurrentStepIndex] = useState(0);
	const [customSchedule, setCustomSchedule] = useState<ScheduleStep[]>(
		SCHEDULE.map((s) => ({ ...s })),
	);
	const [timeLeft, setTimeLeft] = useState(SCHEDULE[0].duration * 60_000);
	const [progressReady, setProgressReady] = useState(false);
	const [isActive, setIsActive] = useState(false);
	const [isFinished, setIsFinished] = useState(false);

	const startTimeRef = useRef<number | null>(null);
	const requestRef = useRef<number | null>(null);
	const { requestPermission, showNotification } = useNotifications();

	// Mutable holder for non-stable callbacks (setStats / setSessions are
	// recreated each render by useLocalStorage). We update the ref via
	// assignment on every render — this is *not* a useEffect, so it does not
	// violate the "react to value changes" anti-pattern. The RAF tick reads
	// from these refs to avoid recreating the animation loop when the
	// setters' identities change.
	const setSessionsRef = useRef(setSessions);
	const setStatsRef = useRef(setStats);
	setSessionsRef.current = setSessions;
	setStatsRef.current = setStats;

	// The RAF clock and persistence interval read the latest remaining time
	// without subscribing to per-frame renders.
	const timeLeftRef = useRef(timeLeft);
	const updateTimeLeft = useCallback(
		(value: number | ((prev: number) => number)) => {
			const next = typeof value === "function" ? value(timeLeftRef.current) : value;
			timeLeftRef.current = next;
			setTimeLeft(next);
		},
		[],
	);

	const currentStep = customSchedule[currentStepIndex];
	const totalDuration = getTotalDuration(customSchedule);

	useEffect(() => {
		try {
			const stored = window.sessionStorage.getItem(PROGRESS_KEY);
			if (stored !== null) {
				const progress = JSON.parse(stored) as Partial<TimerProgress> | null;
				const index = SCHEDULE.findIndex(
					(step) => step.id === progress?.stepId && step.duration === progress.duration,
				);
				const remainingMs = progress?.remainingMs;
				if (
					index >= 0 &&
					typeof remainingMs === "number" &&
					Number.isFinite(remainingMs) &&
					remainingMs > 0 &&
					remainingMs <= SCHEDULE[index].duration * 60_000
				) {
					setCurrentStepIndex(index);
					updateTimeLeft(remainingMs);
				}
			}
		} catch {
			// Storage is optional.
		}
		setProgressReady(true);
	}, [updateTimeLeft]);

	const cancelFrame = useCallback(() => {
		if (requestRef.current !== null) {
			cancelAnimationFrame(requestRef.current);
			requestRef.current = null;
		}
	}, []);

	const enterStep = useCallback(
		(index: number, step: ScheduleStep, autoStart = false) => {
			cancelFrame();
			startTimeRef.current = null;
			setCurrentStepIndex(index);
			updateTimeLeft(step.duration * 60_000);
			setIsFinished(false);
			setIsActive(autoStart);
		},
		[cancelFrame, updateTimeLeft],
	);

	const transitionTo = useCallback(
		(index: number, options?: { autoStart?: boolean }) => {
			const length = customSchedule.length;
			if (length === 0) return;
			const safeIndex = ((index % length) + length) % length;
			enterStep(safeIndex, customSchedule[safeIndex], options?.autoStart);
		},
		[customSchedule, enterStep],
	);

	useEffect(() => {
		if (isActive) {
			const tick = (time: number) => {
				requestRef.current = null;
				if (startTimeRef.current === null) {
					startTimeRef.current =
						time - (currentStep.duration * 60_000 - timeLeftRef.current);
				}
				const elapsed = time - startTimeRef.current;
				const step = currentStep;
				const newTimeLeft = Math.max(step.duration * 60_000 - elapsed, 0);

				updateTimeLeft(newTimeLeft);

				if (newTimeLeft <= 0) {
					setIsFinished(true);
					setIsActive(false);
					startTimeRef.current = null;

					if (settings.notificationSound) {
						const normalizedVolume = Math.min(
							1,
							Math.max(0, settings.notificationVolume / 100),
						);
						playNotificationSound(normalizedVolume);
					}

					if (settings.vibration && navigator.vibrate) {
						navigator.vibrate([200, 100, 200]);
					}

					setStatsRef.current((prev: PomodoroStats) => {
						const newStats = { ...prev };
						if (step.type === "focus") {
							newStats.completedPomodoros += 1;
							newStats.totalWorkTime += step.duration;
							newStats.todaysSessions += 1;
						} else {
							newStats.totalBreakTime += step.duration;
						}
						newStats.totalSessions += 1;
						return newStats;
					});

					setSessionsRef.current((prev) => {
						const completedAt = new Date();
						return [
							...prev,
							{
								id: completedAt.getTime().toString(),
								type: step.type as PomodoroSessionType,
								startTime: new Date(
									completedAt.getTime() - step.duration * 60000,
								).toISOString(),
								endTime: completedAt.toISOString(),
								duration: step.duration,
								completed: true,
								completedAt: completedAt.toISOString(),
							},
						];
					});

					showNotification({
						title:
							step.type === "focus" ? "Work Session Complete!" : "Break Over!",
						body:
							step.type === "focus"
								? "Time to take a break."
								: "Time to get back to work.",
					});
				} else {
					requestRef.current = requestAnimationFrame(tick);
				}
			};

			requestRef.current = requestAnimationFrame(tick);
		} else {
			startTimeRef.current = null;
		}
		return cancelFrame;
	}, [isActive, currentStep, settings, showNotification, updateTimeLeft, cancelFrame]);

	const { id: stepId, duration, type: stepType } = currentStep;
	const pausedTimeLeft = isActive ? null : timeLeft;
	useEffect(() => {
		if (!progressReady) return;
		const canRestore = SCHEDULE.some(
			(step) => step.id === stepId && step.duration === duration && step.type === stepType,
		);
		const saveProgress = () => {
			try {
				const remainingMs = pausedTimeLeft ?? timeLeftRef.current;
				if (!canRestore || remainingMs <= 0) {
					window.sessionStorage.removeItem(PROGRESS_KEY);
					return;
				}
				const progress: TimerProgress = { stepId, duration, remainingMs };
				window.sessionStorage.setItem(PROGRESS_KEY, JSON.stringify(progress));
			} catch {
				// Storage is optional.
			}
		};

		saveProgress();
		if (!isActive || !canRestore) return;
		const interval = setInterval(saveProgress, 1000);

		return () => clearInterval(interval);
	}, [duration, isActive, pausedTimeLeft, progressReady, stepId, stepType]);

	// Auto-advance: when a step completes, schedule a transition to the
	// next step (with autoStart). Routed through transitionTo so all
	// per-step reset work happens in one place.
	useEffect(() => {
		if (!isFinished) return;

		const timeoutId = window.setTimeout(() => {
			transitionTo(currentStepIndex + 1, { autoStart: true });
		}, 0);

		return () => clearTimeout(timeoutId);
	}, [isFinished, currentStepIndex, transitionTo]);

	const start = useCallback(() => {
		if (isFinished) return;
		requestPermission();
		setIsActive(true);
	}, [isFinished, requestPermission]);

	const pause = useCallback(() => {
		cancelFrame();
		startTimeRef.current = null;
		setIsActive(false);
	}, [cancelFrame]);

	const reset = useCallback(() => {
		transitionTo(0);
	}, [transitionTo]);

	const goToNext = useCallback(() => {
		transitionTo(currentStepIndex + 1);
	}, [currentStepIndex, transitionTo]);

	const updateSchedule = useCallback(
		(index: number, updates: Partial<ScheduleStep>) => {
			const step = customSchedule[index];
			if (!step) return;
			const updated = { ...step, ...updates };
			if (!Number.isSafeInteger(updated.duration) || updated.duration <= 0) return;
			if (index === currentStepIndex && updated.duration !== step.duration) {
				const elapsed = step.duration * 60_000 - timeLeftRef.current;
				updateTimeLeft(Math.max(updated.duration * 60_000 - elapsed, 0));
				startTimeRef.current = null;
			}
			setCustomSchedule((prev) => {
				const newSchedule = [...prev];
				newSchedule[index] = updated;
				return newSchedule;
			});
		},
		[customSchedule, currentStepIndex, updateTimeLeft],
	);

	const addStep = useCallback((id: number) => {
		const newStep: ScheduleStep = {
			id,
			type: "focus",
			duration: 25,
			label: "New Step",
			desc: "",
		};
		setCustomSchedule((prev) => [...prev, newStep]);
	}, []);

	const removeStep = useCallback(
		(index: number) => {
			if (customSchedule.length <= 1 || !customSchedule[index]) return;
			const remaining = customSchedule.filter((_, i) => i !== index);
			setCustomSchedule(remaining);
			if (index === currentStepIndex) {
				enterStep(0, remaining[0]);
			} else if (index < currentStepIndex) {
				setCurrentStepIndex(currentStepIndex - 1);
			}
		},
		[customSchedule, currentStepIndex, enterStep],
	);

	return {
		settings,
		setSettings,
		stats,
		setStats,
		sessions,
		setSessions,
		currentStepIndex,
		setCurrentStepIndex,
		customSchedule,
		setCustomSchedule,
		timeLeft,
		setTimeLeft: updateTimeLeft,
		isActive,
		setIsActive,
		isFinished,
		currentStep,
		totalDuration,
		start,
		pause,
		reset,
		goToNext,
		skipToNext: goToNext,
		updateSchedule,
		addStep,
		removeStep,
	};
}
