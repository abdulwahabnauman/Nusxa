import React, { useEffect } from 'react';
import { I18nManager, Pressable, StyleSheet } from 'react-native';
import Animated, {
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';

type ElasticSwitchProps = {
  value: boolean;
  onValueChange: (value: boolean) => void;
  trackColor?: { false?: string; true?: string };
  accessibilityLabel?: string;
  disabled?: boolean;
};

const WIDTH = 44;
const HEIGHT = 24;
const KNOB = 20;
// 3px end padding, so the spring overshoot (~13%) is absorbed inside the pill
// instead of poking the knob past the rounded track edge.
const INSET = 3;
const TRAVEL = WIDTH - KNOB - INSET * 2;
const RTL = I18nManager.isRTL;

// Elastic switch: same states as the platform Switch, but the knob travels on
// a spring (slight overshoot and settle), the track dips on press and the knob
// squashes while held, leaning toward the side the press would select. Pure
// Reanimated shared values, so it runs on the UI thread.
export function ElasticSwitch({
  value,
  onValueChange,
  trackColor,
  accessibilityLabel,
  disabled,
}: ElasticSwitchProps) {
  const progress = useSharedValue(value ? 1 : 0);
  const pressing = useSharedValue(0);

  useEffect(() => {
    progress.value = withSpring(value ? 1 : 0, { stiffness: 620, damping: 22, mass: 0.7 });
  }, [value, progress]);

  const trackStyle = useAnimatedStyle(() => ({
    transform: [{ scale: interpolate(pressing.value, [0, 1], [1, 0.96]) }],
  }));

  const fillStyle = useAnimatedStyle(() => ({ opacity: progress.value }));

  const knobStyle = useAnimatedStyle(() => {
    const dir = RTL ? -1 : 1;
    const lean = interpolate(pressing.value, [0, 1], [0, (value ? -3 : 3) * dir]);
    return {
      transform: [
        { translateX: dir * TRAVEL * progress.value + lean },
        { scaleX: interpolate(pressing.value, [0, 1], [1, 1.14]) },
        { scaleY: interpolate(pressing.value, [0, 1], [1, 0.88]) },
      ],
    };
  });

  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityState={{ checked: value, disabled: !!disabled }}
      accessibilityLabel={accessibilityLabel}
      disabled={disabled}
      hitSlop={8}
      onPressIn={() => {
        pressing.value = withTiming(1, { duration: 90 });
      }}
      onPressOut={() => {
        pressing.value = withSpring(0, { stiffness: 480, damping: 17 });
      }}
      onPress={() => onValueChange(!value)}
    >
      <Animated.View
        style={[
          styles.track,
          { backgroundColor: trackColor?.false ?? '#d4d4d8', opacity: disabled ? 0.5 : 1 },
          trackStyle,
        ]}
      >
        <Animated.View
          style={[
            styles.fill,
            { backgroundColor: trackColor?.true ?? '#2563eb' },
            fillStyle,
          ]}
        />
        <Animated.View
          style={[styles.knob, RTL ? { right: INSET } : { left: INSET }, knobStyle]}
        />
      </Animated.View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  track: {
    width: WIDTH,
    height: HEIGHT,
    borderRadius: HEIGHT / 2,
    justifyContent: 'center',
  },
  fill: {
    ...StyleSheet.absoluteFillObject,
    borderRadius: HEIGHT / 2,
  },
  knob: {
    position: 'absolute',
    top: INSET,
    width: KNOB,
    height: KNOB,
    borderRadius: KNOB / 2,
    backgroundColor: '#ffffff',
    shadowColor: '#000000',
    shadowOpacity: 0.22,
    shadowRadius: 2,
    shadowOffset: { width: 0, height: 1 },
    elevation: 3,
  },
});
