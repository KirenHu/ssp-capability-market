import { HttpGatewayAdapter } from "./http-gateway.js"
import { OdooAdapter } from "./odoo.js"

export function createAdapter(adapterConfig, deps) {
  switch (adapterConfig.id) {
    case "http-gateway":
      return new HttpGatewayAdapter(adapterConfig, deps)
    case "odoo":
      return new OdooAdapter(adapterConfig, deps)
    default:
      throw new Error(`unsupported or disabled ERP adapter "${adapterConfig.id}"; use "http-gateway" or "odoo"`)
  }
}
