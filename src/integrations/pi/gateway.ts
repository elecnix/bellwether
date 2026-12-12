// The gateway pi sends its model requests through (issue #813): the endpoint
// pi's own provider settings give the model in use, which only its host leaves.
import { endpointHost, type GatewayReport } from '../../core/gateway.ts';

export interface PiModel {
  provider: string;
  id: string;
  baseUrl?: string;
}

export interface PiGatewayContext {
  model?: PiModel | undefined;
  modelRegistry?: { isUsingOAuth(model: PiModel): boolean } | undefined;
}

export function piGateway(ctx: PiGatewayContext): GatewayReport | undefined {
  const model = ctx.model;
  const host = model?.baseUrl ? endpointHost(model.baseUrl) : undefined;
  if (!model || !host) return undefined;
  if (model.provider === 'anthropic' && host === 'api.anthropic.com' && ctx.modelRegistry?.isUsingOAuth(model)) return { kind: 'subscription', vendor: 'Anthropic' };
  return { kind: 'host', host };
}
