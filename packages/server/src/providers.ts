import { ProviderRegistry } from "@atlas/provider-sdk";
import { razorpayModule } from "@atlas/providers-razorpay/module";
import { sesModule } from "@atlas/providers-ses/module";
import { whatsappModule } from "@atlas/providers-whatsapp/module";

const builtinProviders = [razorpayModule, whatsappModule];

export function createProviderRegistry(env: NodeJS.ProcessEnv = process.env): ProviderRegistry {
  return ProviderRegistry.fromEnv(env.ATLAS_EXPERIMENTAL_SES === "1" ? [...builtinProviders, sesModule] : builtinProviders, env);
}

export { builtinProviders };
