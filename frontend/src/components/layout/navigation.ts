import { FlaskConical, Activity, AreaChart, BookOpen, CalendarClock, ClipboardCheck, Cpu, Database, Disc, FolderKanban, Gauge, LineChart, Newspaper, Layers, Radio, Settings, TrendingUp, WalletCards } from "lucide-react";
import { CorrelationIcon, DeskIcon, PaperIcon, PayoffIcon, ReportIcon, ResearchChat } from "./ResearchIcons";

export const NAVIGATION_ITEMS = [
  { id: "agent", to: "/", icon: ResearchChat },
  { id: "desk", to: "/desk", icon: DeskIcon },
  { id: "projects", to: "/projects", icon: FolderKanban },
  { id: "news", to: "/news", icon: Newspaper },
  { id: "reports", to: "/reports", icon: ReportIcon },
  { id: "paperTrading", to: "/paper-trading", icon: PaperIcon },
  { id: "portfolio", to: "/portfolio", icon: WalletCards },
  { id: "alphaZoo", to: "/alpha-zoo", icon: Layers },
  { id: "researchLab", to: "/research-lab", icon: FlaskConical },
  { id: "optionsLab", to: "/options", icon: PayoffIcon },
  { id: "correlation", to: "/correlation", icon: CorrelationIcon },
  { id: "scheduled", to: "/scheduled", icon: CalendarClock },
  { id: "runtime", to: "/runtime", icon: Activity },
  { id: "autonomous", to: "/autonomous", icon: Radio },
  { id: "agentBoard", to: "/agent-board", icon: LineChart },
  { id: "advisoryBoard", to: "/advisory-board", icon: ClipboardCheck },
  { id: "positionsBoard", to: "/positions-board", icon: AreaChart },
  { id: "prediction", to: "/prediction", icon: TrendingUp },
  { id: "hub", to: "/hub", icon: Database },
  { id: "simulator", to: "/simulator", icon: Disc },
  { id: "executionAdvisor", to: "/execution-advisor", icon: Gauge },
  { id: "knowledge", to: "/knowledge", icon: BookOpen },
  { id: "modelAdapters", to: "/model-adapters", icon: Cpu },
  { id: "settings", to: "/settings", icon: Settings },
] as const;

export type NavigationItem = typeof NAVIGATION_ITEMS[number];

export function isNavigationActive(to: string, pathname: string): boolean {
  return to === "/" ? pathname === "/" || pathname === "/agent"
    : pathname === to || pathname.startsWith(`${to}/`);
}
