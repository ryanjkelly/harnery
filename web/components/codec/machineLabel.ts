"use client";

import { createContext, useContext } from "react";
import type { CodecPanelScene } from "@/lib/codec/contracts";

/** This machine's label from the live scene; absent in simulations and replays. */
export const LocalMachine = createContext<string | undefined>(undefined);

export interface PanelMachine {
  name: string;
  /** True when the panel is a session on this machine rather than a relayed peer. */
  local: boolean;
}

/** Where a panel runs: a relayed peer's machine, else this machine when known. */
export function panelMachine(
  panel: CodecPanelScene,
  localMachine: string | undefined,
): PanelMachine | undefined {
  if (panel.machine) return { name: panel.machine, local: false };
  return localMachine ? { name: localMachine, local: true } : undefined;
}

export function usePanelMachine(panel: CodecPanelScene): PanelMachine | undefined {
  return panelMachine(panel, useContext(LocalMachine));
}

export function machineTitle(machine: PanelMachine): string {
  return machine.local
    ? `Running on this machine (${machine.name})`
    : `Running on ${machine.name} (via the presence relay)`;
}
