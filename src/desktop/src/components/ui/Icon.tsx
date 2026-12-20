import {
  Brain,
  Check,
  CircleAlert,
  CircleCheck,
  ClipboardPaste,
  Copy,
  Cpu,
  Eye,
  EyeOff,
  House,
  Info,
  KeyRound,
  Layers,
  LogOut,
  MessageSquare,
  Mic,
  Minus,
  Plug,
  RefreshCw,
  Server,
  Settings,
  Square,
  TriangleAlert,
  Unplug,
  Wifi,
  WifiOff,
  X,
  type LucideProps,
} from "lucide-react";

const ICONS = {
  home: House,
  chat: MessageSquare,
  voice: Mic,
  models: Cpu,
  memory: Brain,
  layers: Layers,
  settings: Settings,
  minimize: Minus,
  maximize: Square,
  restore: Copy,
  close: X,
  check: Check,
  info: Info,
  success: CircleCheck,
  warning: TriangleAlert,
  danger: CircleAlert,
  wifi: Wifi,
  wifiOff: WifiOff,
  eye: Eye,
  eyeOff: EyeOff,
  paste: ClipboardPaste,
  signOut: LogOut,
  server: Server,
  key: KeyRound,
  plug: Plug,
  unplug: Unplug,
  refresh: RefreshCw,
} as const;

export type IconName = keyof typeof ICONS;

export interface IconProps extends Omit<LucideProps, "ref"> {
  name: IconName;
  label?: string;
}

export function Icon({ name, label, size = 18, strokeWidth = 1.75, ...rest }: IconProps) {
  const Glyph = ICONS[name];
  return (
    <Glyph
      size={size}
      strokeWidth={strokeWidth}
      aria-hidden={label ? undefined : true}
      aria-label={label}
      role={label ? "img" : undefined}
      {...rest}
    />
  );
}
