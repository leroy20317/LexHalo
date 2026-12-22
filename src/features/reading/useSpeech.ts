import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../services/client';
import {
  inferSpeechLanguage,
  normalizeReadingPreferences,
  resolveSpeechVoice,
  speechLanguage,
} from './speechPreferences';
import type {
  ReadingPreferences,
  SpeechVoice,
  SpeechTarget,
  SpeechController,
} from '../../types/reading';

export interface UseSpeechOptions {
  autoLoadVoices?: boolean;
  preferences?: Partial<ReadingPreferences>;
}

export function useSpeech(options?: UseSpeechOptions): SpeechController {
  const autoLoad = options?.autoLoadVoices ?? true;
  const [voices, setVoices] = useState<SpeechVoice[]>([]);
  const [selectedVoiceId, setSelectedVoiceId] = useState<string>('');
  const [speakingText, setSpeakingText] = useState<string | null>(null);
  const [speakingTarget, setSpeakingTarget] = useState<SpeechTarget>(null);
  const [isLoadingVoices, setIsLoadingVoices] = useState<boolean>(autoLoad);
  const [previousAutoLoad, setPreviousAutoLoad] = useState(autoLoad);
  if (previousAutoLoad !== autoLoad) {
    setPreviousAutoLoad(autoLoad);
    setIsLoadingVoices(autoLoad);
  }
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [speechError, setSpeechError] = useState<string | null>(null);

  // Session generations increase monotonically; previous generations become inactive.
  const sessionGenRef = useRef<number>(0);
  const activePlaybackIdRef = useRef<string | null>(null);
  const unmountedRef = useRef<boolean>(false);

  // Unmount cleanup: cancel any pending session & stop active playback
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      sessionGenRef.current += 1;
      const id = activePlaybackIdRef.current;
      if (id) {
        activePlaybackIdRef.current = null;
        api.stopSpeech(id).catch(() => {});
      }
    };
  }, []);

  // Poll speech status for natural completion
  useEffect(() => {
    if (!speakingText) return;
    let cancelled = false;

    const interval = setInterval(async () => {
      // 1. Snapshot active playback and session generation before starting async status call
      const expectedGen = sessionGenRef.current;
      const expectedPlaybackId = activePlaybackIdRef.current;
      if (!expectedPlaybackId) return;

      try {
        const status = await api.speechStatus();
        if (cancelled) return;

        // Apply status only while the session generation and playback ID still match.
        if (
          sessionGenRef.current !== expectedGen ||
          activePlaybackIdRef.current !== expectedPlaybackId
        ) {
          return;
        }

        const finished =
          !status.speaking || (status.playbackId && status.playbackId !== expectedPlaybackId);

        if (finished) {
          activePlaybackIdRef.current = null;
          setSpeakingText(null);
          setSpeakingTarget(null);
        }
      } catch {
        // ignore
      }
    }, 400);

    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [speakingText]);

  // Load voices on mount or option change
  useEffect(() => {
    if (!autoLoad) return;
    let mounted = true;

    api
      .speechVoices()
      .then((list) => {
        if (!mounted) return;
        setIsLoadingVoices(false);
        if (Array.isArray(list) && list.length > 0) {
          setVoices(list);
          setSelectedVoiceId((prev) => {
            if (prev && list.some((v) => v.id === prev)) return prev;
            return ''; // Empty means automatic language matching, never the first system voice.
          });
          setVoiceError(null);
        } else {
          setVoices([]);
          setVoiceError('系统没有可用声线');
        }
      })
      .catch(() => {
        if (!mounted) return;
        setIsLoadingVoices(false);
        setVoices([]);
        setVoiceError('声线列表加载失败');
      });

    return () => {
      mounted = false;
    };
  }, [autoLoad]);

  const stop = useCallback(async (playbackId?: string) => {
    // Monotonic generation bump invalidates any pending speakText in-flight
    sessionGenRef.current += 1;

    const targetPlaybackId = playbackId || activePlaybackIdRef.current;
    activePlaybackIdRef.current = null;
    setSpeakingText(null);
    setSpeakingTarget(null);

    try {
      await api.stopSpeech(targetPlaybackId || undefined);
    } catch {
      // ignore
    }
  }, []);

  const speak = useCallback(
    async (text: string, target: SpeechTarget = null, voiceId?: string, language?: string) => {
      const trimmed = text.trim();
      if (!trimmed) {
        return;
      }

      if (voiceError) {
        return;
      }

      // 1. Monotonic generation increment cancels prior session before launching a new one
      const myGen = ++sessionGenRef.current;

      if (activePlaybackIdRef.current) {
        const oldId = activePlaybackIdRef.current;
        activePlaybackIdRef.current = null;
        api.stopSpeech(oldId).catch(() => {});
      }

      setSpeechError(null);
      setSpeakingText(trimmed);
      setSpeakingTarget(target);

      const prefs = normalizeReadingPreferences(options?.preferences);
      try {
        let lang = speechLanguage(language);
        const explicitVoice = voiceId || selectedVoiceId;
        if (!lang && !explicitVoice) {
          try {
            const detection = await api.detectLanguage(Array.from(trimmed).slice(0, 4000).join(''));
            lang = speechLanguage(detection.language ?? undefined);
          } catch {
            lang = inferSpeechLanguage(trimmed);
          }
        }
        // Detection is asynchronous: stop/replacement/unmount must cancel before any audio starts.
        if (unmountedRef.current || sessionGenRef.current !== myGen) return;
        if (!lang && !explicitVoice) throw new Error('无法确定朗读语言，请先选择文本语言后重试');
        const chosenVoice = explicitVoice || resolveSpeechVoice(voices, lang, prefs);
        if (!chosenVoice || !voices.some((voice) => voice.id === chosenVoice)) {
          throw new Error(`未找到${lang ? ` ${lang} ` : ''}可用的系统声音，请在朗读设置中检查`);
        }
        const res = await api.speakText({ text: trimmed, voiceId: chosenVoice, rate: prefs.rate });

        // 2. Check if this session was cancelled while speakText was awaiting
        if (unmountedRef.current || sessionGenRef.current !== myGen) {
          // Compensate: stop only this specific late-resolving playback
          await api.stopSpeech(res.playbackId).catch(() => {});
          return;
        }

        activePlaybackIdRef.current = res.playbackId;
      } catch (e) {
        if (sessionGenRef.current === myGen) {
          activePlaybackIdRef.current = null;
          if (!unmountedRef.current) {
            setSpeakingText(null);
            setSpeakingTarget(null);
            setSpeechError(e instanceof Error ? e.message : '朗读启动失败');
          }
        }
        throw e;
      }
    },
    [selectedVoiceId, voiceError, voices, options?.preferences],
  );

  return {
    voices,
    selectedVoiceId,
    setSelectedVoiceId,
    isSpeaking: !!speakingText,
    speakingText,
    speakingTarget,
    isLoadingVoices,
    voiceError,
    speechError,
    speak,
    stop,
  };
}
