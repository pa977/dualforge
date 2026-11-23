import type { AgentCapability, AgentDetectionState, AgentSupportLevel } from '@dualforge/shared';

export interface FreebuffInstallation {
  detected: boolean;
  executablePath: string | null;
  version: string | null;
  message: string;
}

export interface FreebuffCapabilities {
  detected: boolean;
  version: string | null;
  supportLevel: AgentSupportLevel;
  capabilities: AgentCapability[];
  supportedActions: Array<'detectInstallation' | 'inspectCapabilities'>;
  unsupportedOperations: Array<'connect' | 'start' | 'createSession' | 'submitTask' | 'streamEvents' | 'cancelTask' | 'getSessions'>;
  interface: 'interactive-cli' | 'not-installed';
  explanation: string;
}

export interface FreebuffStatus {
  detectionState: AgentDetectionState;
  executablePath: string | null;
  version: string | null;
  connectionStatus: 'disconnected';
  supportLevel: AgentSupportLevel;
  capabilities: AgentCapability[];
  integrationDetails: string;
}
