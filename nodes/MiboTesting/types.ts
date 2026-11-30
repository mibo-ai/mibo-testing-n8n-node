import type { IDataObject } from 'n8n-workflow';

export interface MiboErrorResponse {
  error: {
    code: string;
    details?: Array<{
      location: string;
      msg: string;
      path: string;
      type: string;
    }>;
    message: string;
  };
  success: false;
  timestamp: string;
}

export interface MiboSuccessResponse {
  body?: unknown;
  headers?: Record<string, string | undefined>;
}

export interface WorkflowNode {
  name: string;
  parameters?: IDataObject;
  type: string;
}

export type WorkflowConnections = Record<
  string,
  Record<string, Array<Array<{ node: string; type?: string; index?: number }>>>
>;

export interface FetchedWorkflow {
  nodes: WorkflowNode[];
  connections: WorkflowConnections;
}

export interface NodeOptions {
  includeInputData?: boolean;
  timeout?: number;
}

export interface MetadataFields {
  additionalFields?: string | IDataObject;
  environment?: string;
  version?: string;
}

export interface CanonicalSpan {
  span_id: string;
  parent_span_id: string | null;
  name: string;
  attributes: Record<string, unknown>;
}

export interface CanonicalTracePayload {
  spans: CanonicalSpan[];
  externalMetadata: {
    workflowId: string;
  };
  metadata: IDataObject;
  platformId?: string;
}

export interface SpanSource {
  nodeName: string;
  type: string;
  status: 'success' | 'skipped';
  items: IDataObject[];
  /** Items per output index, for nodes whose chosen output branch is part of their result. */
  branches?: IDataObject[][];
  parameters?: IDataObject;
}

export interface ToolCall {
  /** Tool name as the agent called it (`action.tool`). */
  name: string;
  /** Parsed arguments, or undefined when n8n didn't expose them (issue #23501). */
  arguments?: unknown;
  /** The step's redacted `observation`, serialized. Undefined when the step has none. */
  result?: string;
  /** Display name of the agent node that called it — the parent span. */
  agentNodeName: string;
}

export interface RedactionPolicy {
  automaticEnabled: boolean;
  piiEnabled: boolean;
  manualEnabled: boolean;
  selectors: string[];
}

export interface RedactionResult {
  value: unknown;
  matches: number;
}

export interface RedactionSummary {
  automaticEnabled: boolean;
  piiEnabled: boolean;
  manualEnabled: boolean;
  valuesRedacted: number;
  automaticMatches: number;
  manualMatches: number;
}
