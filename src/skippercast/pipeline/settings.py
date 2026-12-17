"""Resolve provider bindings and jurisdictions before starting network jobs."""
from ..platform.contracts import REPO, ID, load_region, load_catalogs, read_json, within, public_url, validate_station_roles
from .regulations import validate_bindings, validate_region_binding, regional_source_ids


def settings(region_id="morro-bay", root=REPO):
    region=load_region(region_id,root)
    validate_station_roles(region)
    _, sources=load_catalogs(root)
    grids={}
    needs={"sst":"sea-temperature","chlorophyll":"chlorophyll","currents":"surface-currents"}
    for kind, ident in region["pipeline_sources"].items():
        source=sources[ident]
        adapters = {"sst": {"erddap-grid", "noaa-ncss-sst"}, "chlorophyll": {"erddap-grid", "noaa-ncss-chlorophyll", "noaa-s3-chlorophyll"}, "currents": {"erddap-grid", "noaa-ncss-hfr"}}
        if ident not in region["source_bindings"][needs[kind]] or source["review_status"]!="approved" or source["adapter"] not in adapters[kind]:
            raise ValueError("Scheduled grid requires a reviewed, compatible regional binding")
        request=source["request"]
        public_url(request["base_url"])
        grids[kind]={**request,"source_id":ident,"name":source["name"],"adapter":source["adapter"],"documentation_url":source["documentation_url"]}
    jurisdiction_id=region["jurisdiction_id"]
    if not ID.fullmatch(jurisdiction_id): raise ValueError("Invalid jurisdiction id")
    jurisdiction=read_json(within(root,f"jurisdictions/{jurisdiction_id}.json"))
    if jurisdiction["id"]!=jurisdiction_id or jurisdiction["schema_version"]!=1:
        raise ValueError("Jurisdiction mismatch")
    model_ids=[]
    for need in ("wind-forecast","wave-forecast"):
        for ident in region["source_bindings"][need]:
            source=sources[ident]
            if source["adapter"]=="open-meteo" and source["review_status"]=="approved":
                model_ids.append(source["model"])
    regulations=read_json(within(root/"dist",jurisdiction["regulations_asset"]))
    validate_bindings(jurisdiction, regulations)
    validate_region_binding(jurisdiction, regulations, region)
    legal_source_ids=regional_source_ids(jurisdiction, regulations, region)
    watches={k:dict(jurisdiction['watches'][k]) for k in legal_source_ids}
    for watch in watches.values(): public_url(watch['url'])
    harbor=region["harbor"]
    watches['harbor']={'name':harbor['name']+' harbor information','url':public_url(harbor['information_url']),'keywords':harbor['watch_keywords']}
    regulations["area"]=region["name"]+" · "+region["jurisdiction"]
    # Landing labels the dock-totals publisher uses for the ports it covers. A region reads
    # only the publisher ports that are its own landings, so it never shows another coast's trips.
    landing_source=sources["landing-reports"]
    report_ports={}
    # This collector writes the public daily feed. Missing or non-public rights
    # must block both fetches and replay, even if the source was otherwise approved.
    if (landing_source["review_status"]=="approved" and landing_source.get("publication_allowed") is True
            and landing_source.get("rights", {}).get("public_display")=="allowed"):
        report_ports=landing_source.get("report_ports")
        if not isinstance(report_ports, dict) or not report_ports or not all(isinstance(k,str) and isinstance(v,str) and k and v for k,v in report_ports.items()):
            raise ValueError("landing-reports source needs report_ports")
    return {"region":region,"grids":grids,"watches":watches,"jurisdiction":jurisdiction,
            "regulations":regulations,"legal_source_ids":legal_source_ids,"model_ids":model_ids,
            "report_ports":region_report_ports(report_ports, region["landing_names"])}


def region_report_ports(report_ports, landing_names):
    """Publisher ports whose port name is one of the region's landings ("Avila" -> "Avila Beach").

    Whole-word prefix match, publisher order kept; a region with no matching landing gets {}.
    """
    def own(port):
        return any(port==name or port.startswith(name+" ") for name in landing_names)
    return {label:port for label,port in report_ports.items() if own(port)}


def previous_for_region(previous, region_id):
    if previous is None: return {}
    if not isinstance(previous,dict): raise ValueError("Prior feed envelope must be an object")
    if not previous: return {}
    version=previous.get("schema_version")
    if type(version) is not int or version!=1: raise ValueError("Unsupported prior feed")
    # The only pre-region feed was Morro Bay. Never migrate it to another coast.
    if previous.get("region_id", "morro-bay")!=region_id:
        raise ValueError("Previous feed belongs to another region")
    return previous
