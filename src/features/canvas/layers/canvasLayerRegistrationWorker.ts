import { registerLayers, type RegistrationInput } from './canvasLayerRegistration';

self.onmessage = (event: MessageEvent<RegistrationInput>) => {
  self.postMessage(registerLayers(event.data));
};
