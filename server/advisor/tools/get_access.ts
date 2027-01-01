import {accessLaunches, accessLicense} from '../data/access.ts';
import {PORT_IDS, portName} from '../links.ts';
import {TOOL_RESULT_MAX, type AdvisorTool} from './tool.ts';

const launchNote = 'Unlisted prices, opening hours and other details are unknown. Quote only the listed facts with their source and check date. Even listed hours are not live status. Confirm current access, fees and conditions with the operator; give its phone when listed. No finding about whether a launch is safe.';

export const getAccess: AdvisorTool = {
  name: 'get_access',
  description: 'Use for launch ramps, hoists, launch fees, parking and California sport fishing licenses. For launches provide exactly one exact port ID or public facility name. For a license question use topic license and include the pier name if one was asked about. This tool is the source for who needs a license (not get_rules); never give a license age or price from memory. Never apply the general public-pier exception to a named pier unless named_pier confirms it; the pier list alone is not confirmation. For an unknown pier exemption or license price, say it is unknown and point to the CDFW source. Other fishing regulations still come only from get_rules. Use the checked dates and sources, report unknowns and any omitted places, and never say a launch is open now or safe.',
  input_schema: {type: 'object', additionalProperties: false, required: ['topic'], properties: {
    topic: {type: 'string', enum: ['launch', 'license']},
    port: {type: 'string', enum: [...PORT_IDS]},
    launch: {type: 'string', description: 'Exact public facility name or ID, instead of port.'},
    pier: {type: 'string', description: 'Exact pier name or guide ID, only for named license questions.'},
  }},
  roles: ['angler', 'skipper', 'crew'],
  intent: 'access',
  async run(input, ctx) {
    const {topic, port, launch, pier} = input;
    if (topic === 'license') {
      if (port !== undefined || launch !== undefined || (pier !== undefined && (typeof pier !== 'string' || !pier.trim())))
        throw new Error('use only the pier name for a named-pier license question');
      return {result: accessLicense(pier, ctx.now)};
    }
    if (topic !== 'launch' || pier !== undefined || (port === undefined) === (launch === undefined))
      throw new Error('choose launch with exactly one port or launch name, or choose license');
    if (port !== undefined && (typeof port !== 'string' || !PORT_IDS.has(port))) throw new Error('unknown port');
    if (launch !== undefined && (typeof launch !== 'string' || !launch.trim())) throw new Error('unknown launch');
    const places = accessLaunches(typeof port === 'string' ? {port} : {name: launch as string}, ctx.now, ctx.language === 'es' ? 'es' : 'en');
    if (!places) throw new Error('unknown or ambiguous public launch; ask for the exact public name or port');
    const result = {...typeof port === 'string' ? {port, port_name: portName(port)} : {}, launches: places, omitted_places: 0,
      note: launchNote, ...places.length ? {} : {availability: 'Unknown: no checked launch is recorded for this port.'}};
    // Slice only whole rows before the engine serializes its tool result. Never return truncated JSON or a half-sourced fact.
    while (result.launches.length && JSON.stringify(result).length >= TOOL_RESULT_MAX) {
      result.launches.pop();
      result.omitted_places++;
    }
    return {result};
  },
};
