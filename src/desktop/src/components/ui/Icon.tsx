import {
  ArrowDown,
  Bell,
  Bot,
  Brain,
  CalendarDays,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Clock,
  ClipboardPaste,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  Eye,
  FileText,
  EyeOff,
  House,
  Image as ImageGlyph,
  Info,
  KeyRound,
  Layers,
  LogOut,
  MessageSquare,
  MessageSquarePlus,
  Mic,
  Minus,
  Paperclip,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  SendHorizontal,
  Server,
  Settings,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  TriangleAlert,
  Unplug,
  Volume2,
  Wifi,
  WifiOff,
  Wrench,
  X,
  Zap,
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
  send: SendHorizontal,
  stop: Square,
  attach: Paperclip,
  plus: Plus,
  newChat: MessageSquarePlus,
  trash: Trash2,
  edit: Pencil,
  search: Search,
  chevronDown: ChevronDown,
  chevronRight: ChevronRight,
  arrowDown: ArrowDown,
  sparkles: Sparkles,
  tool: Wrench,
  shield: ShieldAlert,
  zap: Zap,
  image: ImageGlyph,
  file: FileText,
  retry: RotateCcw,
  bot: Bot,
  copy: Copy,
  bell: Bell,
  calendar: CalendarDays,
  clock: Clock,
  download: Download,
  external: ExternalLink,
  speaker: Volume2,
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
