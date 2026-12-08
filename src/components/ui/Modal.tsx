import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Modal as RNModal,
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  KeyboardAvoidingView,
} from 'react-native';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withTiming,
  withSpring,
  runOnJS,
} from 'react-native-reanimated';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useTheme } from '../../theme/provider';
import { useI18n } from '../../i18n';
import { useReducedMotion } from '../../hooks/useReducedMotion';

interface ModalProps {
  visible: boolean;
  onClose: () => void;
  title?: string;
  children: React.ReactNode;
  showClose?: boolean;
}

// Card entrance/exit springs. Kept gentle so it reads as a settle, not a bounce.
const ENTER_SPRING = { damping: 20, stiffness: 260, mass: 0.9 };
const EXIT_MS = 150;

export function Modal({
  visible,
  onClose,
  title,
  children,
  showClose = true,
}: ModalProps) {
  const { colors, typography, spacing, borderRadius } = useTheme();
  const { t } = useI18n();
  const reducedMotion = useReducedMotion();

  // Stay mounted through the exit animation; RNModal unmounts instantly otherwise.
  const [mounted, setMounted] = useState(visible);
  const mountedRef = useRef(visible);

  const backdrop = useSharedValue(visible ? 1 : 0);
  const translateY = useSharedValue(visible ? 0 : 24);
  const scale = useSharedValue(visible ? 1 : 0.96);

  const finishClose = useCallback(() => {
    mountedRef.current = false;
    setMounted(false);
  }, []);

  useEffect(() => {
    if (visible) {
      mountedRef.current = true;
      setMounted(true);
      backdrop.value = 0;
      translateY.value = 24;
      scale.value = 0.96;
      if (reducedMotion) {
        backdrop.value = withTiming(1, { duration: 120 });
        translateY.value = 0;
        scale.value = 1;
      } else {
        backdrop.value = withTiming(1, { duration: 180 });
        translateY.value = withSpring(0, ENTER_SPRING);
        scale.value = withSpring(1, ENTER_SPRING);
      }
      return;
    }
    if (!mountedRef.current) return;
    if (reducedMotion) {
      finishClose();
      return;
    }
    backdrop.value = withTiming(0, { duration: EXIT_MS });
    translateY.value = withTiming(18, { duration: EXIT_MS });
    scale.value = withTiming(0.97, { duration: EXIT_MS }, (finished) => {
      if (finished) runOnJS(finishClose)();
    });
  }, [visible, reducedMotion, backdrop, translateY, scale, finishClose]);

  const backdropStyle = useAnimatedStyle(() => ({ opacity: backdrop.value }));
  const cardStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }, { scale: scale.value }],
  }));

  return (
    <RNModal
      visible={mounted}
      transparent
      animationType="none"
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        behavior="padding"
        keyboardVerticalOffset={0}
        style={styles.wrapper}
      >
        <Animated.View style={[styles.overlay, backdropStyle]}>
          <TouchableOpacity
            style={styles.overlayTouch}
            activeOpacity={1}
            onPress={onClose}
            accessibilityRole="none"
          >
            <View style={{ flex: 1 }} />
          </TouchableOpacity>
        </Animated.View>
        <Animated.View
          style={[
            styles.content,
            {
              backgroundColor: colors.background.surface,
              borderRadius: borderRadius.xl,
              padding: spacing.xl,
              maxHeight: '80%',
            },
            cardStyle,
          ]}
        >
          {title && (
            <View style={styles.header}>
              <Text style={[typography.heading.h3, { color: colors.text.primary }]}>
                {title}
              </Text>
              {showClose && (
                <TouchableOpacity
                  onPress={onClose}
                  style={styles.closeButton}
                  accessibilityLabel={t.common.close}
                  accessibilityRole="button"
                >
                  <MaterialCommunityIcons
                    name="close"
                    size={24}
                    color={colors.text.secondary}
                  />
                </TouchableOpacity>
              )}
            </View>
          )}
          <ScrollView showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
            {children}
          </ScrollView>
        </Animated.View>
      </KeyboardAvoidingView>
    </RNModal>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.4)',
  },
  overlayTouch: {
    flex: 1,
  },
  content: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 16,
  },
  closeButton: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
