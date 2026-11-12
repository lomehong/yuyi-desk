import type { ReactElement } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { YuyiTaskStage } from "@/yuyi/api";
import type { Theme } from "@/styles/theme";
import { stageBadgeTone, type StageBadgeTone } from "./wechat-model";

/** v3 §6.3 阶段徽章令牌映射（纯函数，供测试与消费方复用） */
export function stageColors(
  theme: Theme,
  tone: StageBadgeTone,
): { bar: string; background: string; foreground: string } {
  switch (tone) {
    case "amber":
      return {
        bar: theme.colors.statusWarning,
        background: theme.colors.statusWarningTint,
        foreground: theme.colors.statusWarning,
      };
    case "danger":
      return {
        bar: theme.colors.statusDanger,
        background: theme.colors.statusDangerTint,
        foreground: theme.colors.statusDanger,
      };
    case "accent":
      return {
        bar: theme.colors.accentBright,
        background: theme.colors.surface3,
        foreground: theme.colors.accentBright,
      };
    case "surface":
      return {
        bar: theme.colors.foregroundExtraMuted,
        background: theme.colors.surface3,
        foreground: theme.colors.foregroundMuted,
      };
  }
}

/**
 * v3 §6.3：静态阶段色调样式。
 * `docs/unistyles.md` 禁用 `useUnistyles()`，颜色一律经 StyleSheet 主题回调在模块级绑定；
 * 运行时只按 tone 选样式对象，不读动态 theme。
 */
export const stageToneStyles = StyleSheet.create((theme) => ({
  amberBg: { backgroundColor: theme.colors.statusWarningTint },
  dangerBg: { backgroundColor: theme.colors.statusDangerTint },
  accentBg: { backgroundColor: theme.colors.surface3 },
  surfaceBg: { backgroundColor: theme.colors.surface3 },
  amberText: { color: theme.colors.statusWarning },
  dangerText: { color: theme.colors.statusDanger },
  accentText: { color: theme.colors.accentBright },
  surfaceText: { color: theme.colors.foregroundMuted },
  amberBar: { borderLeftColor: theme.colors.statusWarning },
  dangerBar: { borderLeftColor: theme.colors.statusDanger },
  accentBar: { borderLeftColor: theme.colors.accentBright },
  surfaceBar: { borderLeftColor: theme.colors.foregroundExtraMuted },
  amberDot: { backgroundColor: theme.colors.statusWarning },
  dangerDot: { backgroundColor: theme.colors.statusDanger },
  accentDot: { backgroundColor: theme.colors.accentBright },
  surfaceDot: { backgroundColor: theme.colors.foregroundExtraMuted },
}));

export const stageToneBg = {
  amber: stageToneStyles.amberBg,
  danger: stageToneStyles.dangerBg,
  accent: stageToneStyles.accentBg,
  surface: stageToneStyles.surfaceBg,
} as const;

export const stageToneText = {
  amber: stageToneStyles.amberText,
  danger: stageToneStyles.dangerText,
  accent: stageToneStyles.accentText,
  surface: stageToneStyles.surfaceText,
} as const;

export const stageToneBar = {
  amber: stageToneStyles.amberBar,
  danger: stageToneStyles.dangerBar,
  accent: stageToneStyles.accentBar,
  surface: stageToneStyles.surfaceBar,
} as const;

export const stageToneDot = {
  amber: stageToneStyles.amberDot,
  danger: stageToneStyles.dangerDot,
  accent: stageToneStyles.accentDot,
  surface: stageToneStyles.surfaceDot,
} as const;

export function StageBadge({
  stage,
  stalled,
}: {
  stage: YuyiTaskStage;
  stalled?: boolean;
}): ReactElement {
  const { t } = useTranslation();
  const tone = stageBadgeTone(stage);
  return (
    // v3 §6.3：停滞角标用 amber 描边（不改主徽章）
    <View style={[styles.badge, stageToneBg[tone], stalled && styles.stalledBorder]}>
      <Text style={[styles.text, stageToneText[tone]]} numberOfLines={1}>
        {t(`wechat.stage.${stage}`)}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  badge: {
    borderRadius: theme.borderRadius.full,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 1,
    alignSelf: "flex-start",
  },
  text: { fontSize: theme.fontSize.code, fontWeight: theme.fontWeight.medium },
  stalledBorder: {
    borderWidth: 1,
    borderColor: theme.colors.statusWarning,
  },
}));
