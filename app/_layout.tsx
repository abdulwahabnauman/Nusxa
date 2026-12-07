import React, { useEffect, useState } from 'react';
import { View, StyleSheet, LogBox, AppState, Text } from 'react-native';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import Constants from 'expo-constants';
import { useFonts } from 'expo-font';
import {
  Inter_400Regular,
  Inter_400Regular_Italic,
  Inter_500Medium,
  Inter_600SemiBold,
  Inter_700Bold,
  Inter_700Bold_Italic,
} from '@expo-google-fonts/inter';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { ThemeProvider, useTheme } from '../src/theme/provider';
import { openDatabase } from '../src/db/database';
import { getProfile , updateProfile , ensureProfileRow } from '../src/db/repositories/profile';


import { ensureNameForLanguage } from '../src/utils/profileName';
import { useAuthStore } from '../src/stores/auth-store';
import { useSettingsStore, hydrateSettings } from '../src/stores/settings-store';
import { useThemeStore, hydrateTheme } from '../src/stores/theme-store';
import { configureNotifications, syncRefillNotifications, syncFollowUpNotifications } from '../src/utils/notifications';
import { dedupeActiveMedicines, cleanupDeadSchedules } from '../src/utils/savePrescription';
import { useNotificationResponseHandler } from '../src/hooks/useNotificationHandler';
import { I18nProvider, useI18n } from '../src/i18n';
import { AnimatedSplash, SPLASH_BACKGROUND } from '../src/components/ui/AnimatedSplash';
import { BiometricLock } from '../src/components/ui/BiometricLock';
import { Button } from '../src/components/ui/Button';
import OnboardingScreen from './onboarding';
import { ErrorBoundary } from '../src/components/ui/ErrorBoundary';
import { GlobalToast } from '../src/components/ui/GlobalToast';
import { isAppLockEnabled, isLockExemptOverlay } from '../src/utils/appLock';
import type { Profile } from '../src/types/models';

// Expo Go removed Android push-token support in SDK 53, and expo-notifications
// logs a scary-looking warning/error just for importing the module (its
// DevicePushTokenAutoRegistration side-effect fires at require time). Nusxa
// only uses LOCAL scheduled notifications, which work fine in Expo Go — so
// silence that false alarm there. Real dev builds/APKs never emit it.
if (Constants.appOwnership === 'expo') {
  LogBox.ignoreLogs([
    'expo-notifications: Android Push notifications',
    'functionality is not fully supported in Expo Go',
  ]);
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 30_000,
    },
  },
});

function AppContent() {
  const { colors, mode, typography, spacing } = useTheme();
  const { t } = useI18n();
  const { setProfile, setLoaded, profile, isLoaded } = useAuthStore();
  const appLockEnabled = useAuthStore((s) => s.appLockEnabled);
  const isLocked = useAuthStore((s) => s.isLocked);
  const setAppLockEnabled = useAuthStore((s) => s.setAppLockEnabled);
  const setLocked = useAuthStore((s) => s.setLocked);
  const [dbReady, setDbReady] = useState(false);
  const [dbFatal, setDbFatal] = useState(false);
  const [initAttempt, setInitAttempt] = useState(0);
  const [splashAnimationDone, setSplashAnimationDone] = useState(false);
  const syncLanguage = useSettingsStore((s) => s.setLanguage);
  const syncElderlyMode = useThemeStore((s) => s.setElderlyMode);
  const syncHighContrast = useThemeStore((s) => s.setHighContrast);
  const restoreThemePreference = useThemeStore((s) => s.restorePreference);
  // Live layout direction — driven from JS so language switches flip the UI
  // instantly in both directions without needing an app restart.
  const language = useSettingsStore((s) => s.language);

  // Load the bundled typefaces: Inter for Latin text (same metrics on both
  // platforms) and the Nastaliq face used for Urdu.
  const [fontsLoaded] = useFonts({
    NotoNastaliqUrdu: require('../assets/fonts/NotoNastaliqUrdu.ttf'),
    Inter_400Regular,
    Inter_400Regular_Italic,
    Inter_500Medium,
    Inter_600SemiBold,
    Inter_700Bold,
    Inter_700Bold_Italic,
  });

  // Handle notification taps — navigate to medicine detail
  useNotificationResponseHandler();

  useEffect(() => {
    async function init() {
      try {
        // Initialize with minimal required services
        await configureNotifications();

        // App lock lives in SecureStore (independent of the DB). When it is
        // set up, every cold start begins behind the lock gate — hydrate it
        // before anything that can stall so the gate always shows.
        try {
          if (await isAppLockEnabled()) {
            setAppLockEnabled(true);
            setLocked(true);
          }
        } catch (lockError) {
          console.error('[Init] App lock check failed:', lockError);
        }

        try {
          await openDatabase();
        } catch (dbError) {
          console.error('[Init] Database failed, retrying once:', dbError);
          try {
            await openDatabase();
          } catch (secondError) {
            // The app cannot function without its database. Continuing (the
            // old behavior) rendered empty screens with every query throwing —
            // show a real error with a retry instead of pretending to work.
            console.error('[Init] Database failed twice, showing recovery screen:', secondError);
            setDbFatal(true);
            return;
          }
        }
        setDbReady(true);

        // Self-heal the singleton profile row. Restores of backups exported
        // without a profile (and some upgrade paths) can leave the table
        // empty, which turns every preference toggle into a silent no-op —
        // the symptom users see as "settings reset after closing the app".
        try {
          await ensureProfileRow();
        } catch (stubError) {
          console.error('[Init] Could not ensure profile row:', stubError);
        }

        // The settings store's import-time load usually runs before the DB
        // opens and falls back to defaults — re-apply the saved values now so
        // the user's language/preferences survive a cold start.
        try {
          await hydrateSettings();
        } catch (hydrateError) {
          console.error('[Init] Settings hydration failed:', hydrateError);
        }

        // Same for theme preferences (elderly mode, high contrast, theme).
        try {
          await hydrateTheme();
        } catch (hydrateError) {
          console.error('[Init] Theme hydration failed:', hydrateError);
        }

        // Remove duplicate medicines left over from re-scans that happened
        // before fuzzy matching existed (no-op once the list is clean).
        try {
          await dedupeActiveMedicines();
        } catch (dedupeError) {
          console.error('[Init] Duplicate cleanup failed:', dedupeError);
        }

        // Drop dead schedule generations stacked by re-scans from builds
        // before schedule replacement existed (no-op once clean).
        try {
          await cleanupDeadSchedules();
        } catch (deadScheduleError) {
          console.error('[Init] Schedule cleanup failed:', deadScheduleError);
        }
        
        let existingProfile: Profile | null = null;
        try {
          existingProfile = await getProfile();
        } catch (profileError) {
          console.error('[Init] Could not read profile:', profileError);
        }
        
        // Check if we have a profile record at all
        if (!existingProfile) {
          // New user - no profile exists, show onboarding
          if (__DEV__) console.log('[Init] No profile found, showing onboarding');
          return;
        }
        
        // Onboarding counts as complete ONLY when the profile has a name in
        // either language and the completion flag. Anything else forces the
        // setup flow again — this keeps the gate deterministic across Expo
        // Go, dev clients and release APKs (which retain the SQLite file
        // across upgrade installs).
        const needsOnboarding =
          (!existingProfile.name && !existingProfile.name_ur) || !existingProfile.onboarding_complete;
        
        if (needsOnboarding) {
          if (__DEV__) console.log('[Init] Missing name or incomplete onboarding - showing onboarding');
          try {
            await updateProfile({ onboarding_complete: false });
          } catch (error) {
            console.error('[Init] Failed to reset onboarding flag:', error);
          }
          // Leave the auth-store profile null so the onboarding screen shows
          return;
        }
        
        setProfile(existingProfile);
        // Sync language preference from DB to settings store
        if (existingProfile.language) {
          syncLanguage(existingProfile.language as 'en' | 'ur');
          // Upgrade installs stored a single name spelling; backfill the
          // selected language's column in the background when it is empty.
          void ensureNameForLanguage(existingProfile.language as 'en' | 'ur');
        }
        // Sync elderly mode from DB
        if (existingProfile.elderly_mode !== undefined) {
          syncElderlyMode(!!existingProfile.elderly_mode);
        }
        // Sync high-contrast mode from DB
        if (existingProfile.high_contrast !== undefined) {
          syncHighContrast(!!existingProfile.high_contrast);
        }
        // Sync theme preference (light/dark/system) from DB
        if (existingProfile.theme_preference) {
          restoreThemePreference(existingProfile.theme_preference);
        }

        // Reconcile throttled refill reminders with current inventory
        void syncRefillNotifications();
        // Arm follow-up visit reminders for prescriptions with a visit date
        void syncFollowUpNotifications();
      } catch (error) {
        console.error('[Init] Fatal initialization error:', error);
        // Critical failures still caught here
      } finally {
        setLoaded(true);
      }
    }
    init();
  }, [initAttempt, setProfile, setLoaded, setAppLockEnabled, setLocked, syncLanguage, syncElderlyMode, syncHighContrast, restoreThemePreference]);

  // Lock the app as soon as it drops to the background when app lock is on.
  // Reads the store imperatively so the listener never goes stale. Transient
  // OS sheets (pickers, share sheets) are exempt — they background the app
  // for a moment and must not land the user on the PIN pad on return.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (
        state === 'background' &&
        useAuthStore.getState().appLockEnabled &&
        !isLockExemptOverlay()
      ) {
        useAuthStore.getState().setLocked(true);
      }
    });
    return () => sub.remove();
  }, []);

  // Routes are file-based in expo-router, so conditionally declaring
  // <Stack.Screen name="onboarding" /> never restricted navigation — the
  // tabs rendered anyway and users could skip setup entirely (which also
  // left the auth-store profile null, disabling the lock gate). Imperative
  // router.replace() from here fights the native stack's surface lifecycle
  // (remount loop), so onboarding is rendered as a full replacement gate,
  // exactly like the lock screen: nothing underneath mounts until setup
  // completes and setProfile() flips this off.
  const showOnboarding =
    !profile || !profile.onboarding_complete || (!profile.name && !profile.name_ur);

  const retryInit = () => {
    setDbFatal(false);
    setDbReady(false);
    setLoaded(false);
    setInitAttempt((n) => n + 1);
  };

  if (dbFatal) {
    return (
      <View style={[styles.fatal, { backgroundColor: colors.background.primary }]}>
        <Text
          style={[typography.heading.h3, { color: colors.text.primary, textAlign: 'center' }]}
          accessibilityRole="header"
        >
          {t.dbError.title}
        </Text>
        <Text
          style={[
            typography.body.base,
            { color: colors.text.secondary, textAlign: 'center', marginTop: spacing.sm },
          ]}
        >
          {t.dbError.body}
        </Text>
        <Button
          title={t.common.retry}
          onPress={retryInit}
          style={{ marginTop: spacing.lg, alignSelf: 'stretch' }}
        />
      </View>
    );
  }

  if (!dbReady || !isLoaded || !splashAnimationDone || !fontsLoaded) {
    return (
      <View style={[styles.loading, { backgroundColor: SPLASH_BACKGROUND }]}>
        <AnimatedSplash
          ready={fontsLoaded}
          onAnimationDone={() => setSplashAnimationDone(true)}
        />
      </View>
    );
  }

  // Lock gate replaces the entire navigation stack — nothing underneath is
  // reachable (or visible) until the user unlocks. It must NOT depend on the
  // auth-store profile: on installs where onboarding never completed, init
  // returns early and profile stays null, which used to silently disable the
  // gate even with app lock enabled — the app opened straight past the PIN.
  const lockGateActive = appLockEnabled && isLocked;

  return (
    <View style={{ flex: 1, direction: language === 'ur' ? 'rtl' : 'ltr' }}>
      <StatusBar style={mode === 'dark' ? 'light' : 'dark'} />
      {lockGateActive ? (
        <BiometricLock onUnlock={() => setLocked(false)} />
      ) : showOnboarding ? (
        <OnboardingScreen />
      ) : (
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: colors.background.primary },
          animation: 'slide_from_right',
        }}
      >
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="onboarding" />
        <Stack.Screen name="scan" options={{ presentation: 'modal' }} />
        <Stack.Screen name="processing" options={{ presentation: 'fullScreenModal', gestureEnabled: false }} />
        <Stack.Screen name="review" options={{ presentation: 'card' }} />
        <Stack.Screen name="medicine/new" options={{ presentation: 'card' }} />
        <Stack.Screen name="medicine/[id]" options={{ presentation: 'card' }} />
        <Stack.Screen name="prescription/[id]" options={{ presentation: 'card' }} />
        <Stack.Screen name="schedule" options={{ presentation: 'card' }} />
        <Stack.Screen name="chat" options={{ presentation: 'card' }} />
        <Stack.Screen name="emergency-card" options={{ presentation: 'card' }} />
        <Stack.Screen name="doctor-visit" options={{ presentation: 'card' }} />
        <Stack.Screen name="analytics" options={{ presentation: 'card' }} />
      </Stack>
      )}
    </View>
  );
}

export default function RootLayout() {
  return (
    <GestureHandlerRootView style={styles.root}>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <I18nProvider>
            <ErrorBoundary>
              <AppContent />
              <GlobalToast />
            </ErrorBoundary>
          </I18nProvider>
        </ThemeProvider>
      </QueryClientProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  loading: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fatal: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
  },
});
