import { IconCode, IconHeadset, IconMicroscope, IconShieldCheckFilled, IconStack2Filled } from "@tabler/icons-react";

export const teamIcons: Record<string, typeof IconCode> = {
  Design: IconStack2Filled,
  QA: IconShieldCheckFilled,
  Research: IconMicroscope,
  Engineering: IconCode,
  Support: IconHeadset,
};

export const teams = Object.keys(teamIcons);
