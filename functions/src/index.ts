import {setGlobalOptions} from "firebase-functions/v2";
import {initializeApp} from "firebase-admin/app";

initializeApp();
setGlobalOptions({maxInstances: 10});

export {registerPersonaActivity} from "./persona/personaActivityPush.js";
export {cancelPersonaCreation} from "./persona/customCreation.js";
export {onboardCreatePersona} from "./persona/onboardCreatePersona.js";
export {regeneratePersonaImages} from "./persona/regeneratePersonaImages.js";
export {selectPresetPersona} from "./persona/selectPresetPersona.js";
export {seedPresets} from "./persona/seedPresets.js";
export {chat} from "./chat/chat.js";
export {moderate} from "./moderation/moderate.js";
export {registerFcmToken} from "./push/registerFcmToken.js";
export {setUserTimeZone} from "./proactive/setUserTimeZone.js";
export {setProactiveContext} from "./proactive/setProactiveContext.js";
export {tickProactiveLifeClock} from "./proactive/tickProactiveLifeClock.js";
export {recordEntitlement} from "./billing/recordEntitlement.js";
export {pruneStaleUsers} from "./cleanup/pruneStaleUsers.js";
export {deleteUserData} from "./cleanup/deleteUserData.js";

export {compareImageModels} from "./evaluation/compareImageModels.js";

export {setAIConsent} from "./privacy/aiConsent.js";
