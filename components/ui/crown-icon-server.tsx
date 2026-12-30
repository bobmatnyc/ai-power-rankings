import { AiPRMark } from "./aipr-brand";
import { cn } from "@/lib/utils";

export function ResponsiveCrownIcon({ className }: { className?: string; priority?: boolean }) {
  return <AiPRMark className={cn("w-9 h-auto md:w-12 text-primary", className)} />;
}
