use std::cmp::{Ordering, Reverse};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::ops::RangeInclusive;

use serde::{de::DeserializeOwned, Deserialize, Serialize};

use crate::service::{
    aggregate_2027_mob, clean_geocode_address, extract_restrictions, geocode_origin_error,
    haversine_m, is_restricted_by, parallel_map, workplace_note, Backend, CarRoute, GeocodedPoint,
    MobSlot2027, ProfileFilter, RawInstitution, SearchError, TransitRoute,
    KAKAO_KEY_MISSING_REASON, TRANSIT_REASON_KEY_MISSING,
};

const MAX_COMPARE_TARGETS: usize = 20;
const MAX_TARGETS_RAW_BYTES: usize = 512;
const MAX_SIGUNGUS_RAW_BYTES: usize = 128;
const MAX_MONTHS_RAW_BYTES: usize = 64;

type Params = HashMap<String, String>;
type Result<T> = std::result::Result<T, SearchError>;
type Target = (u32, u64);
const GOV: &str = "https://apiv2.gongikmoa.com/gov";
const YEARS: [u32; 3] = [2026, 2025, 2024];
const CLOSED: &str = "과거 1지망 마감 (2지망 기회 희박)";

fn invalid(key: &str) -> SearchError {
    SearchError::BadRequest(format!("{key} 값이 올바르지 않습니다."))
}

fn number(key: &str, value: &str, range: RangeInclusive<u32>) -> Result<u32> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > 10 || !trimmed.bytes().all(|c| c.is_ascii_digit()) {
        return Err(invalid(key));
    }
    trimmed
        .parse()
        .ok()
        .filter(|n| range.contains(n))
        .ok_or_else(|| invalid(key))
}

fn csv_numbers(
    key: &str,
    raw: &str,
    range: RangeInclusive<u32>,
    max_items: usize,
    max_raw_bytes: usize,
) -> Result<Vec<u32>> {
    if raw.len() > max_raw_bytes {
        return Err(invalid(key));
    }
    let mut out = Vec::new();
    for s in raw.split(',') {
        if out.len() >= max_items {
            return Err(invalid(key));
        }
        out.push(number(key, s, range.clone())?);
    }
    Ok(out)
}

struct Query {
    districts: Vec<u32>,
    round: u32,
    stack: usize,
    months: Vec<u32>,
    max_minutes: Option<u32>,
    filters: Vec<ProfileFilter>,
}

impl Query {
    fn parse(p: &Params) -> Result<Self> {
        let opt = |key| p.get(key).map(|s| s.trim()).filter(|s| !s.is_empty());
        let districts = if let Some(raw) = p.get("sigungus") {
            let values = csv_numbers("sigungus", raw, 1..=u32::MAX, 5, MAX_SIGUNGUS_RAW_BYTES)?;
            if values.iter().collect::<HashSet<_>>().len() != values.len() {
                return Err(invalid("sigungus"));
            }
            values
        } else {
            vec![number(
                "sigungu",
                p.get("sigungu").map_or("", String::as_str),
                1..=u32::MAX,
            )?]
        };
        Ok(Self {
            districts,
            round: number("round", opt("round").unwrap_or("1"), 1..=2)?,
            stack: number("myStack", opt("myStack").unwrap_or("0"), 0..=3)? as usize,
            months: opt("months")
                .map(|s| csv_numbers("months", s, 1..=12, 12, MAX_MONTHS_RAW_BYTES))
                .transpose()?
                .unwrap_or_default(),
            max_minutes: opt("maxTransitMin")
                .map(|s| number("maxTransitMin", s, 15..=120))
                .transpose()?,
            filters: ProfileFilter::parse_csv(p.get("filters").map_or("", String::as_str))
                .map_err(SearchError::BadRequest)?,
        })
    }
}

fn targets(p: &Params) -> Result<Vec<Target>> {
    let raw = p.get("targets").ok_or_else(|| invalid("targets"))?;
    if raw.len() > MAX_TARGETS_RAW_BYTES {
        return Err(invalid("targets"));
    }
    let mut targets = Vec::new();
    for token in raw.split(',') {
        let (district, code) = token
            .trim()
            .split_once(':')
            .ok_or_else(|| invalid("targets"))?;
        let district = number("targets", district, 1..=u32::MAX)?;
        let code_trimmed = code.trim();
        if code_trimmed.is_empty()
            || code_trimmed.len() > 20
            || !code_trimmed.bytes().all(|c| c.is_ascii_digit())
        {
            return Err(invalid("targets"));
        }
        let code = code_trimmed
            .parse::<u64>()
            .ok()
            .filter(|&c| c > 0)
            .ok_or_else(|| invalid("targets"))?;
        if targets.len() == MAX_COMPARE_TARGETS {
            return Err(invalid("targets"));
        }
        targets.push((district, code));
    }
    let mut seen = HashSet::new();
    targets.retain(|t| seen.insert(*t));
    Ok(targets)
}

fn rows<T: DeserializeOwned>(backend: &Backend, path: &str) -> Result<Vec<T>> {
    let body = backend
        .get_text_with_retry(&format!("{GOV}/{path}"), false)
        .map_err(|_| SearchError::Upstream("모집 자료 조회 실패".into()))?;
    serde_json::from_str(&body).map_err(|_| SearchError::Upstream("모집 자료 형식 오류".into()))
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Institution {
    institution_code: u64,
    sigungu_code: u32,
    sigungu_name: String,
    name: String,
    inst_type: String,
    address: String,
    workplace_note: Option<String>,
    is_hq_address: bool,
    phone: Option<String>,
    restrictions: Vec<String>,
    service_fields: Vec<String>,
    slots_2027: Vec<MobSlot2027>,
    #[serde(flatten)]
    commute: Commute,
}

impl Institution {
    fn new(
        inst: RawInstitution,
        district: u32,
        district_name: &str,
        slots: Vec<MobSlot2027>,
    ) -> Self {
        let restrictions = extract_restrictions(&inst);
        let address = inst.address.unwrap_or_default();
        let workplace_note = workplace_note(&address).map(str::to_owned);
        Self {
            institution_code: inst.institution_code,
            sigungu_code: district,
            sigungu_name: district_name.into(),
            name: inst.name,
            inst_type: inst.inst_type,
            address,
            is_hq_address: workplace_note.is_some(),
            workplace_note,
            phone: inst.phone_number,
            restrictions,
            service_fields: Vec::new(),
            slots_2027: slots,
            commute: Commute::default(),
        }
    }
}

pub(crate) struct Openings {
    district_name: String,
    institutions: Vec<(RawInstitution, u32, Vec<MobSlot2027>)>,
}

fn openings(backend: &Backend, district: u32) -> Result<Openings> {
    let data = backend
        .fetch_next_mob(district)
        .map_err(|_| SearchError::Upstream("2027 티오 목록 조회 실패".into()))?;
    let district_name = data
        .iter()
        .find_map(|r| {
            r.sigungu
                .as_ref()
                .map(|s| s.name.trim())
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
        .or_else(|| {
            backend
                .fetch_sigungus()
                .ok()
                .and_then(|res| res.items.into_iter().find(|s| s.code == district))
                .map(|s| s.name)
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or_else(|| district.to_string());
    Ok(Openings {
        district_name,
        institutions: aggregate_2027_mob(data),
    })
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Commute {
    distance_m: Option<i64>,
    car: Option<CarRoute>,
    #[serde(skip_serializing_if = "Option::is_none")]
    car_reason: Option<&'static str>,
    transit: Option<TransitRoute>,
    transit_reason: Option<String>,
}

fn resolve_optional_origin(
    backend: &Backend,
    origin_address: Option<&str>,
) -> Result<Option<GeocodedPoint>> {
    let Some(addr) = origin_address else {
        return Ok(None);
    };
    backend
        .geocode_origin(addr)
        .map_err(|e| geocode_origin_error(e, "기준 주소 조회 실패"))?
        .map(Some)
        .ok_or_else(|| {
            SearchError::BadRequest(
                "기준 주소를 찾을 수 없습니다. 도로명 또는 지번 주소를 확인해 주세요.".into(),
            )
        })
}

fn geocode_addresses<'a>(
    backend: &Backend,
    addresses: impl Iterator<Item = &'a str>,
) -> HashMap<String, GeocodedPoint> {
    let unique: BTreeSet<_> = addresses
        .map(clean_geocode_address)
        .filter(|s| !s.is_empty())
        .collect();
    let mut coords = HashMap::new();
    let mut missing = Vec::new();
    for address in unique {
        if let Some(cached) = backend.cached_geocode(address) {
            if let Some(pt) = cached {
                coords.insert(address.to_owned(), pt);
            }
        } else {
            missing.push(address);
        }
    }
    if !missing.is_empty() {
        coords.extend(
            parallel_map(missing, |address| {
                backend
                    .geocode(address)
                    .ok()
                    .flatten()
                    .map(|pt| (address.to_owned(), pt))
            })
            .into_iter()
            .flatten(),
        );
    }
    coords
}

fn routes_for_coords(
    backend: &Backend,
    origin: &GeocodedPoint,
    coords: &HashMap<String, GeocodedPoint>,
    addresses: &[String],
) -> HashMap<String, Commute> {
    let dests: Vec<[f64; 2]> = addresses
        .iter()
        .filter_map(|addr| coords.get(addr).map(|d| [d.x, d.y]))
        .collect();
    if dests.is_empty() {
        return HashMap::new();
    }
    let o = [origin.x, origin.y];
    let car_map = backend.warm_car_routes(o, &dests);
    let transit_map = backend.warm_transit_routes(o, &dests);
    addresses
        .iter()
        .filter_map(|addr| {
            let d = coords.get(addr)?;
            let car_key = crate::service::QuantizedRouteKey::new([o[0], o[1], d.x, d.y], false);
            let transit_key = crate::service::QuantizedRouteKey::new([o[0], o[1], d.x, d.y], true);
            let (car, car_reason) = crate::service::route_result(
                car_map
                    .get(&car_key)
                    .cloned()
                    .unwrap_or(Err(crate::service::TRANSIT_REASON_UPSTREAM_ERROR)),
            );
            let (transit, transit_reason) = transit_map
                .get(&transit_key)
                .cloned()
                .unwrap_or((None, None));
            Some((
                addr.clone(),
                Commute {
                    distance_m: Some(haversine_m(o[1], o[0], d.y, d.x).round() as i64),
                    car,
                    car_reason,
                    transit,
                    transit_reason,
                },
            ))
        })
        .collect()
}

fn commutes<'a>(
    backend: &Backend,
    origin: Option<&GeocodedPoint>,
    addresses: impl Iterator<Item = &'a str>,
) -> HashMap<String, Commute> {
    let Some(o) = origin else {
        return HashMap::new();
    };
    let coords = geocode_addresses(backend, addresses);
    let keys: Vec<String> = coords.keys().cloned().collect();
    routes_for_coords(backend, o, &coords, &keys)
}

#[derive(Clone, Deserialize, Default, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
struct Record {
    institution_code: u64,
    year: u32,
    round: u32,
    start_date: String,
    vacancy: u32,
    first_choice_applicants: u32,
    second_choice_applicants: u32,
    first0: u32,
    first1: u32,
    first2: u32,
    first3: u32,
    #[serde(default)]
    jeon_gong_applicants: u32,
    #[serde(default)]
    budae: String,
    #[serde(default)]
    seon_bok_mu_yn: String,
}

impl Record {
    fn unfilled(&self) -> bool {
        self.vacancy > self.first_choice_applicants
    }
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct YearEvidence {
    year: u32,
    round: u32,
    slot_count: u32,
    #[serde(skip)]
    positive_vacancy_slots: u32,
    total_vacancy: u64,
    total_first_choice: u64,
    total_second_choice: u64,
    first_choice_rate: Option<f64>,
    higher_stack_applicants: u64,
    same_stack_applicants: u64,
    zero_stack_applicants: u64,
    jeon_gong_applicants: u64,
    unfilled_slots: u32,
    cleared_higher_stack_slots: u32,
}

fn ratio(count: u64, seats: u64) -> Option<f64> {
    (seats > 0).then_some(count as f64 / seats as f64)
}

fn evidence(records: &[Record], query: &Query) -> Vec<YearEvidence> {
    let mut years = BTreeMap::new();
    for r in records
        .iter()
        .filter(|r| r.round == query.round && YEARS.contains(&r.year))
    {
        let e = years
            .entry(Reverse(r.year))
            .or_insert_with(|| YearEvidence {
                year: r.year,
                round: r.round,
                ..Default::default()
            });
        let stacks = [r.first0, r.first1, r.first2, r.first3];
        let higher: u64 = stacks[query.stack + 1..]
            .iter()
            .copied()
            .map(u64::from)
            .sum();
        e.slot_count += 1;
        e.positive_vacancy_slots += u32::from(r.vacancy > 0);
        e.total_vacancy = e.total_vacancy.saturating_add(u64::from(r.vacancy));
        e.total_first_choice += u64::from(r.first_choice_applicants);
        e.total_second_choice += u64::from(r.second_choice_applicants);
        e.higher_stack_applicants += higher;
        e.same_stack_applicants += u64::from(stacks[query.stack]);
        e.zero_stack_applicants += u64::from(r.first0);
        e.jeon_gong_applicants += u64::from(r.jeon_gong_applicants);
        e.unfilled_slots += u32::from(r.unfilled());
        e.cleared_higher_stack_slots += u32::from(higher < u64::from(r.vacancy));
        e.first_choice_rate = ratio(e.total_first_choice, e.total_vacancy);
    }
    years.into_values().collect()
}

fn month(slot: &MobSlot2027) -> Option<u32> {
    slot.start_date
        .get(5..7)?
        .parse()
        .ok()
        .filter(|m| (1..=12).contains(m))
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PortfolioCandidate {
    #[serde(flatten)]
    inst: Institution,
    matching_slots_2027: Vec<MobSlot2027>,
    month_matched: bool,
    total_quota_2027: u32,
    matching_quota_2027: u32,
    year_evidence: Vec<YearEvidence>,
    observed_years: Vec<u32>,
    observed_round: u32,
    first_choice_unfilled_years: Vec<u32>,
    total_unfilled_history_slots: u32,
    same_stack_contest_ratio: f64,
    historical_first_choice_rate: Option<f64>,
    within_commute_limit: Option<bool>,
    suitability: &'static str,
    warnings: Vec<&'static str>,
    insufficient_evidence_reasons: Vec<&'static str>,
    #[serde(skip)]
    cleared_ratio: f64,
}

impl PortfolioCandidate {
    fn new(inst: Institution, quota: u32, records: &[Record], q: &Query) -> Self {
        let matching_slots: Vec<_> = inst
            .slots_2027
            .iter()
            .filter(|s| q.months.is_empty() || month(s).is_some_and(|m| q.months.contains(&m)))
            .cloned()
            .collect();
        let years = evidence(records, q);
        let seats = years
            .iter()
            .map(|e| e.total_vacancy)
            .fold(0, u64::saturating_add);
        let first_rate = ratio(years.iter().map(|e| e.total_first_choice).sum(), seats);
        let same_rate = ratio(years.iter().map(|e| e.same_stack_applicants).sum(), seats);
        let cleared_ratio = ratio(
            years
                .iter()
                .map(|e| u64::from(e.cleared_higher_stack_slots))
                .sum(),
            years
                .iter()
                .map(|e| u64::from(e.positive_vacancy_slots))
                .sum(),
        )
        .unwrap_or(-1.0);
        let unfilled_years: Vec<_> = years
            .iter()
            .filter(|e| e.unfilled_slots > 0)
            .map(|e| e.year)
            .collect();
        let mut reasons = Vec::new();
        match years.len() {
            0 => reasons.push("동일 회차 과거 이력 없음"),
            1 => reasons.push("관측 연도 1년 이하"),
            _ => (),
        }
        if !years.is_empty() && seats == 0 {
            reasons.push("과거 관측 공석 0명");
        }
        if years.iter().any(|e| e.jeon_gong_applicants > 0) {
            reasons.push("전공자 지원 포함 (기관별 우선순위 미공개)");
        }
        if inst.is_hq_address {
            reasons.push("본청 주소 기준 (실제 배치지 미정)");
        }
        if !q.months.is_empty() && matching_slots.is_empty() {
            reasons.push("2027 희망 월 공석 불일치");
        }
        Self {
            inst,
            matching_quota_2027: matching_slots
                .iter()
                .map(|s| s.vacancy)
                .fold(0, u32::saturating_add),
            month_matched: !matching_slots.is_empty(),
            matching_slots_2027: matching_slots,
            total_quota_2027: quota,
            observed_years: years.iter().map(|e| e.year).collect(),
            observed_round: q.round,
            total_unfilled_history_slots: years.iter().map(|e| e.unfilled_slots).sum(),
            warnings: if !years.is_empty() && seats > 0 && unfilled_years.is_empty() {
                vec![CLOSED]
            } else {
                Vec::new()
            },
            first_choice_unfilled_years: unfilled_years,
            suitability: if years.len() < 2 || first_rate.is_none() {
                "근거 부족 참고"
            } else if cleared_ratio >= 0.75 && first_rate.is_some_and(|r| r <= 1.0) {
                "안정권 참고"
            } else if cleared_ratio >= 0.5 {
                "적정 경합"
            } else {
                "소신 지원"
            },
            year_evidence: years,
            historical_first_choice_rate: first_rate,
            same_stack_contest_ratio: same_rate.unwrap_or_default(),
            insufficient_evidence_reasons: reasons,
            within_commute_limit: None,
            cleared_ratio,
        }
    }
}

fn first_order(a: &PortfolioCandidate, b: &PortfolioCandidate) -> Ordering {
    let pref = |c: &PortfolioCandidate| {
        (
            c.within_commute_limit != Some(true),
            c.inst.is_hq_address,
            !c.month_matched,
            c.within_commute_limit == Some(false),
        )
    };
    let effective_same = |c: &PortfolioCandidate| {
        if c.historical_first_choice_rate.is_some() {
            c.same_stack_contest_ratio
        } else {
            f64::INFINITY
        }
    };
    pref(a)
        .cmp(&pref(b))
        .then_with(|| b.cleared_ratio.total_cmp(&a.cleared_ratio))
        .then_with(|| effective_same(a).total_cmp(&effective_same(b)))
        .then_with(|| {
            a.inst
                .commute
                .distance_m
                .unwrap_or(i64::MAX)
                .cmp(&b.inst.commute.distance_m.unwrap_or(i64::MAX))
        })
        .then_with(|| a.inst.institution_code.cmp(&b.inst.institution_code))
}

fn second_order(a: &PortfolioCandidate, b: &PortfolioCandidate) -> Ordering {
    a.first_choice_unfilled_years
        .is_empty()
        .cmp(&b.first_choice_unfilled_years.is_empty())
        .then_with(|| {
            a.historical_first_choice_rate
                .unwrap_or(f64::INFINITY)
                .total_cmp(&b.historical_first_choice_rate.unwrap_or(f64::INFINITY))
        })
        .then_with(|| first_order(a, b))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Pair {
    first_choice_code: u64,
    second_choice_code: u64,
    rationale: Vec<String>,
    warnings: Vec<String>,
    combined_months: BTreeSet<u32>,
}

fn pairs(first: &[&PortfolioCandidate], second: &[&PortfolioCandidate]) -> Vec<Pair> {
    let mut result = Vec::new();
    for a in first {
        let dates: HashSet<_> = a
            .matching_slots_2027
            .iter()
            .map(|s| &s.start_date)
            .collect();
        let complementary = |b: &PortfolioCandidate| {
            !dates.is_empty()
                && b.matching_slots_2027
                    .iter()
                    .any(|s| !dates.contains(&s.start_date))
        };
        let best = second
            .iter()
            .copied()
            .filter(|b| b.inst.institution_code != a.inst.institution_code)
            .min_by_key(|b| {
                (
                    b.first_choice_unfilled_years.is_empty(),
                    !b.month_matched,
                    !complementary(b),
                )
            });
        let Some(b) = best else { continue };
        let mut rationale = vec![
            format!(
                "1지망 · {} · 희망 조건 공석 {}명",
                a.suitability, a.matching_quota_2027
            ),
            format!(
                "2지망 · 동일 회차 과거 1지망 미달 {}건",
                b.total_unfilled_history_slots
            ),
        ];
        if complementary(b) {
            rationale.push("두 후보의 소집일 선택지에 다른 날짜가 있습니다.".into());
        }
        let warnings = a
            .insufficient_evidence_reasons
            .iter()
            .map(|s| format!("1지망 · {s}"))
            .chain(
                b.insufficient_evidence_reasons
                    .iter()
                    .chain(&b.warnings)
                    .map(|s| format!("2지망 · {s}")),
            )
            .collect();
        result.push((
            b.first_choice_unfilled_years.is_empty(),
            Pair {
                first_choice_code: a.inst.institution_code,
                second_choice_code: b.inst.institution_code,
                rationale,
                warnings,
                combined_months: a
                    .matching_slots_2027
                    .iter()
                    .chain(&b.matching_slots_2027)
                    .filter_map(month)
                    .collect(),
            },
        ));
    }
    result.sort_by_key(|(without_history, _)| *without_history);
    result.into_iter().take(6).map(|(_, pair)| pair).collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Portfolio {
    origin_address: Option<String>,
    failed_history_queries: Vec<(u32, u32)>,
    first_choice_candidates: Vec<PortfolioCandidate>,
    second_choice_candidates: Vec<PortfolioCandidate>,
    recommended_pairs: Vec<Pair>,
}

struct MergedInstitution {
    inst: RawInstitution,
    primary_district: u32,
    district_names: Vec<String>,
    districts: Vec<u32>,
    slots: Vec<MobSlot2027>,
    slot_max_counts: HashMap<MobSlot2027, usize>,
}

fn merge_multiset<T: Clone + Eq + std::hash::Hash>(
    target: &mut Vec<T>,
    max_counts: &mut HashMap<T, usize>,
    incoming: Vec<T>,
) {
    let mut local_counts: HashMap<T, usize> = HashMap::new();
    for item in incoming {
        let occ = local_counts.entry(item.clone()).or_insert(0);
        *occ += 1;
        if *occ > max_counts.get(&item).copied().unwrap_or(0) {
            target.push(item);
        }
    }
    for (item, occ) in local_counts {
        let best = max_counts.entry(item).or_insert(0);
        *best = (*best).max(occ);
    }
}

fn build_candidates(
    districts: &[u32],
    regions: Vec<Openings>,
    records: &mut HashMap<Target, Vec<Record>>,
    failed: &[(u32, u32)],
    q: &Query,
) -> Vec<PortfolioCandidate> {
    let mut merged: HashMap<u64, MergedInstitution> = HashMap::new();
    let mut order = Vec::new();
    for (&district, area) in districts.iter().zip(regions) {
        for (inst, _quota, slots) in area.institutions {
            let code = inst.institution_code;
            if code == 0 || q.filters.iter().any(|&f| is_restricted_by(&inst, f)) {
                continue;
            }
            if let Some(entry) = merged.get_mut(&code) {
                if !entry.districts.contains(&district) {
                    entry.districts.push(district);
                }
                if !entry.district_names.contains(&area.district_name) {
                    entry.district_names.push(area.district_name.clone());
                }
                merge_multiset(&mut entry.slots, &mut entry.slot_max_counts, slots);
            } else {
                order.push(code);
                let mut merged_slots = Vec::new();
                let mut slot_max_counts = HashMap::new();
                merge_multiset(&mut merged_slots, &mut slot_max_counts, slots);
                merged.insert(
                    code,
                    MergedInstitution {
                        inst,
                        primary_district: district,
                        district_names: vec![area.district_name.clone()],
                        districts: vec![district],
                        slots: merged_slots,
                        slot_max_counts,
                    },
                );
            }
        }
    }

    let mut candidates = Vec::with_capacity(order.len());
    for code in order {
        let mut entry = merged.remove(&code).expect("ordered merged institution");
        entry.slots.sort_by(|a, b| a.start_date.cmp(&b.start_date));
        let quota = entry
            .slots
            .iter()
            .map(|s| s.vacancy)
            .fold(0, u32::saturating_add);
        let mut history = Vec::new();
        if entry.districts.len() == 1 {
            if let Some(list) = records.remove(&(entry.districts[0], code)) {
                history = list;
            }
        } else {
            let mut max_counts: HashMap<Record, usize> = HashMap::new();
            for &d in &entry.districts {
                if let Some(list) = records.remove(&(d, code)) {
                    merge_multiset(&mut history, &mut max_counts, list);
                }
            }
        }
        let info = Institution::new(
            entry.inst,
            entry.primary_district,
            &entry.district_names.join(", "),
            entry.slots,
        );
        let mut candidate = PortfolioCandidate::new(info, quota, &history, q);
        if failed.iter().any(|&(d, _)| entry.districts.contains(&d)) {
            candidate
                .insufficient_evidence_reasons
                .push("일부 연도 모집 이력 조회 실패");
        }
        candidates.push(candidate);
    }
    candidates
}

fn apply_commute_routes(
    candidates: &mut [PortfolioCandidate],
    resolved: &HashMap<String, Commute>,
    max_minutes: Option<u32>,
) {
    for c in candidates {
        let clean = clean_geocode_address(&c.inst.address);
        if let Some(route) = resolved.get(clean) {
            c.inst.commute = route.clone();
            c.within_commute_limit = max_minutes
                .zip(c.inst.commute.transit.as_ref())
                .map(|(m, t)| t.minutes <= f64::from(m));
        }
    }
}

fn select_top_candidates(
    candidates: &[PortfolioCandidate],
    coords: &HashMap<String, GeocodedPoint>,
    resolved: &HashMap<String, Commute>,
) -> (Vec<usize>, Vec<usize>) {
    let mut eligible = Vec::new();
    let mut unrouted = Vec::new();
    for (i, c) in candidates.iter().enumerate() {
        let clean = clean_geocode_address(&c.inst.address);
        if clean.is_empty() || !coords.contains_key(clean) || resolved.contains_key(clean) {
            eligible.push(i);
        } else {
            unrouted.push(i);
        }
    }
    let pick = |cmp: fn(&PortfolioCandidate, &PortfolioCandidate) -> Ordering| {
        let mut picked = eligible.clone();
        picked.sort_by(|&a, &b| cmp(&candidates[a], &candidates[b]));
        if picked.len() >= 15 {
            picked.truncate(15);
            return picked;
        }
        let mut rest = unrouted.clone();
        rest.sort_by(|&a, &b| cmp(&candidates[a], &candidates[b]));
        let need = 15 - picked.len();
        picked.extend(rest.into_iter().take(need));
        picked
    };
    (pick(first_order), pick(second_order))
}

fn push_missing_route_reason(c: &mut PortfolioCandidate) {
    if c.inst.commute.car.is_some() && c.inst.commute.transit.is_some() {
        return;
    }
    if c.inst.commute.car_reason == Some(KAKAO_KEY_MISSING_REASON) {
        c.insufficient_evidence_reasons
            .push("카카오 REST API 키 미설정 (통근 경로 미확인)");
    } else if c.inst.commute.car.is_some()
        && c.inst.commute.transit_reason.as_deref() == Some(TRANSIT_REASON_KEY_MISSING)
    {
        c.insufficient_evidence_reasons
            .push("대중교통 키 미설정 (자동차 경로만 확인)");
    } else if c.inst.commute.transit.is_some() && c.inst.commute.car.is_none() {
        c.insufficient_evidence_reasons
            .push("자동차 경로 미확인 (대중교통만 확인)");
    } else {
        c.insufficient_evidence_reasons.push("통근 경로 미확인");
    }
}

pub(crate) fn portfolio(backend: &Backend, p: &Params) -> Result<Portfolio> {
    let q = Query::parse(p)?;
    let origin_address = crate::service::optional_address(p, "address")?;
    let origin = resolve_optional_origin(backend, origin_address)?;
    let regions = parallel_map(q.districts.clone(), |d| openings(backend, d))
        .into_iter()
        .collect::<Result<Vec<_>>>()?;
    let queries = q
        .districts
        .iter()
        .flat_map(|&d| YEARS.map(|year| (d, year)))
        .collect();
    let history = parallel_map(queries, |(d, year)| {
        let path = format!("mob/plans?year={year}&round={}&sigunguCode={d}", q.round);
        ((d, year), rows::<Record>(backend, &path))
    });
    let mut failed = Vec::new();
    let mut records: HashMap<Target, Vec<Record>> = HashMap::new();
    for ((d, year), result) in history {
        match result {
            Ok(rows) => {
                for r in rows
                    .into_iter()
                    .filter(|r| r.year == year && r.round == q.round)
                {
                    records.entry((d, r.institution_code)).or_default().push(r);
                }
            }
            Err(_) => failed.push((d, year)),
        }
    }
    if failed.len() == q.districts.len() * YEARS.len() {
        return Err(SearchError::Upstream(
            "모집 자료 조회 실패: 모든 지역·연도 실패".into(),
        ));
    }
    let mut candidates = build_candidates(&q.districts, regions, &mut records, &failed, &q);
    let mut coords = HashMap::new();
    let mut resolved = HashMap::new();
    if let Some(ref o) = origin {
        coords = geocode_addresses(backend, candidates.iter().map(|c| c.inst.address.as_str()));
        for c in &mut candidates {
            if let Some(pt) = coords.get(clean_geocode_address(&c.inst.address)) {
                c.inst.commute.distance_m = Some(haversine_m(o.y, o.x, pt.y, pt.x).round() as i64);
            }
        }
        let mut first_order_idx: Vec<_> = (0..candidates.len()).collect();
        first_order_idx.sort_by(|&a, &b| first_order(&candidates[a], &candidates[b]));
        let mut second_order_idx: Vec<_> = (0..candidates.len()).collect();
        second_order_idx.sort_by(|&a, &b| second_order(&candidates[a], &candidates[b]));
        let mut initial_addrs = Vec::new();
        let mut seen_addrs = HashSet::new();
        let mut fi = 0;
        let mut si = 0;
        while initial_addrs.len() < 32
            && (fi < first_order_idx.len() || si < second_order_idx.len())
        {
            for idx in [
                first_order_idx.get(fi).copied(),
                second_order_idx.get(si).copied(),
            ]
            .into_iter()
            .flatten()
            {
                let clean = clean_geocode_address(&candidates[idx].inst.address);
                if !clean.is_empty()
                    && coords.contains_key(clean)
                    && seen_addrs.insert(clean.to_owned())
                {
                    initial_addrs.push(clean.to_owned());
                    if initial_addrs.len() == 32 {
                        break;
                    }
                }
            }
            if fi < first_order_idx.len() {
                fi += 1;
            }
            if si < second_order_idx.len() {
                si += 1;
            }
        }
        resolved = routes_for_coords(backend, o, &coords, &initial_addrs);
        apply_commute_routes(&mut candidates, &resolved, q.max_minutes);
    }
    candidates.sort_by(first_order);
    let mut first: Vec<_> = (0..candidates.len().min(15)).collect();
    let mut second: Vec<_> = (0..candidates.len()).collect();
    second.sort_by(|&a, &b| second_order(&candidates[a], &candidates[b]));
    second.truncate(15);
    if let Some(ref o) = origin {
        let mut extra_addrs = Vec::new();
        let mut seen_extra = HashSet::new();
        for &idx in first.iter().chain(&second) {
            let clean = clean_geocode_address(&candidates[idx].inst.address);
            if !clean.is_empty()
                && coords.contains_key(clean)
                && !resolved.contains_key(clean)
                && seen_extra.insert(clean.to_owned())
            {
                extra_addrs.push(clean.to_owned());
            }
        }
        if !extra_addrs.is_empty() {
            resolved.extend(routes_for_coords(backend, o, &coords, &extra_addrs));
            apply_commute_routes(&mut candidates, &resolved, q.max_minutes);
            (first, second) = select_top_candidates(&candidates, &coords, &resolved);
        }
        for c in &mut candidates {
            push_missing_route_reason(c);
        }
    }
    let mut seen = HashSet::new();
    let top_indices: Vec<_> = first
        .iter()
        .chain(&second)
        .copied()
        .filter(|i| seen.insert(*i))
        .collect();
    let codes: Vec<_> = top_indices
        .iter()
        .map(|&i| candidates[i].inst.institution_code)
        .collect();
    let fields_map = backend.fetch_service_fields_for_codes(&codes);
    for i in top_indices {
        let mut names = fields_map
            .get(&candidates[i].inst.institution_code)
            .cloned()
            .unwrap_or_default();
        names.sort();
        candidates[i].inst.service_fields = names;
    }
    let selected = |indices: &[usize]| indices.iter().map(|&i| &candidates[i]).collect::<Vec<_>>();
    let first = selected(&first);
    let second = selected(&second);
    Ok(Portfolio {
        origin_address: origin.map(|o| o.address),
        failed_history_queries: failed,
        recommended_pairs: pairs(&first, &second),
        first_choice_candidates: first.into_iter().cloned().collect(),
        second_choice_candidates: second.into_iter().cloned().collect(),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SlotSummary {
    year: u32,
    round: u32,
    start_date: String,
    vacancy: u32,
    first_choice_applicants: u32,
    second_choice_applicants: u32,
    first_choice_rate: Option<f64>,
    second_choice_rate: Option<f64>,
}

fn latest(history: &[Record], round: u32) -> Option<SlotSummary> {
    history
        .iter()
        .filter(|r| r.round == round)
        .max_by_key(|r| (r.year, &r.start_date))
        .map(|r| SlotSummary {
            year: r.year,
            round,
            start_date: r.start_date.clone(),
            vacancy: r.vacancy,
            first_choice_applicants: r.first_choice_applicants,
            second_choice_applicants: r.second_choice_applicants,
            first_choice_rate: ratio(r.first_choice_applicants.into(), r.vacancy.into()),
            second_choice_rate: ratio(r.second_choice_applicants.into(), r.vacancy.into()),
        })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CompareItem {
    #[serde(flatten)]
    inst: Institution,
    r#type: String,
    service_field_basis: &'static str,
    quota_2027: u32,
    latest_round1: Option<SlotSummary>,
    latest_round2: Option<SlotSummary>,
    unfilled_history_count: usize,
    observed_years: BTreeSet<Reverse<u32>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Comparison {
    origin_address: Option<String>,
    items: Vec<CompareItem>,
}

pub(crate) fn compare(backend: &Backend, p: &Params) -> Result<Comparison> {
    let targets = targets(p)?;
    let origin_address = crate::service::optional_address(p, "address")?;
    let origin = resolve_optional_origin(backend, origin_address)?;
    let requested: HashSet<_> = targets.iter().copied().collect();
    let districts: BTreeSet<_> = targets.iter().map(|t| t.0).collect();
    let regions = parallel_map(districts.into_iter().collect(), |d| {
        let area = openings(backend, d)?;
        let mut directory: HashMap<_, _> = backend
            .fetch_institutions(d)
            .map_err(|_| SearchError::Upstream("기관 목록 조회 실패".into()))?
            .into_iter()
            .filter(|i| requested.contains(&(d, i.institution_code)))
            .map(|i| (i.institution_code, i))
            .collect();
        let mut plans = HashMap::new();
        for (inst, _, slots) in area.institutions {
            let code = inst.institution_code;
            if requested.contains(&(d, code)) {
                plans.insert(code, slots);
                directory.entry(code).or_insert(inst);
            }
        }
        let district_name = area.district_name;
        Ok(directory
            .into_iter()
            .map(|(code, i)| {
                (
                    (d, code),
                    Institution::new(
                        i,
                        d,
                        &district_name,
                        plans.remove(&code).unwrap_or_default(),
                    ),
                )
            })
            .collect::<Vec<_>>())
    })
    .into_iter()
    .collect::<Result<Vec<_>>>()?;
    let mut directory: HashMap<_, _> = regions.into_iter().flatten().collect();
    let selected = targets
        .iter()
        .map(|t| {
            directory.remove(t).ok_or_else(|| {
                SearchError::BadRequest(format!(
                    "선택한 시·군·구에서 기관 {}을 찾을 수 없습니다.",
                    t.1
                ))
            })
        })
        .collect::<Result<Vec<_>>>()?;
    let routes = commutes(
        backend,
        origin.as_ref(),
        selected.iter().map(|i| i.address.as_str()),
    );
    let codes: Vec<_> = selected.iter().map(|i| i.institution_code).collect();
    let fields_map = backend.fetch_service_fields_for_codes(&codes);
    let items = parallel_map(selected, |mut inst| {
        let code = inst.institution_code;
        let mut history: Vec<Record> = rows(backend, &format!("mob/plans/{code}"))?;
        history.retain(|r| r.institution_code == code);
        let mut names = fields_map.get(&code).cloned().unwrap_or_default();
        names.sort();
        inst.service_fields = names;
        inst.commute = routes
            .get(clean_geocode_address(&inst.address))
            .cloned()
            .unwrap_or_default();
        Ok(CompareItem {
            r#type: inst.inst_type.clone(),
            service_field_basis: "기관 연간 계획 기준",
            quota_2027: inst
                .slots_2027
                .iter()
                .map(|s| s.vacancy)
                .fold(0, u32::saturating_add),
            latest_round1: latest(&history, 1),
            latest_round2: latest(&history, 2),
            unfilled_history_count: history.iter().filter(|r| r.unfilled()).count(),
            observed_years: history.iter().map(|r| Reverse(r.year)).collect(),
            inst,
        })
    })
    .into_iter()
    .collect::<Result<Vec<_>>>()?;
    Ok(Comparison {
        origin_address: origin_address.map(str::to_owned),
        items,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_get_and_post() {
        for (key, raw) in [
            ("sigungus", ""),
            ("sigungus", "1,2,3,4,5,6"),
            ("sigungus", "1,1"),
            ("sigungu", "1,2"),
            ("sigungus", "0"),
            ("sigungus", "1,x"),
            ("round", "3"),
            ("round", "0"),
            ("myStack", "4"),
            ("myStack", "-1"),
            ("months", "0"),
            ("months", "1,13"),
            ("months", "2,"),
            ("months", "1,2,3,4,5,6,7,8,9,10,11,12,1"),
            ("maxTransitMin", "14"),
            ("maxTransitMin", "121"),
            ("filters", "other"),
        ] {
            let mut params = crate::parse_query("sigungu=1");
            params.insert(key.into(), raw.into());
            let json = serde_json::to_string(&params).unwrap();
            for input in [params, crate::post_params(json.as_bytes()).unwrap()] {
                assert!(
                    matches!(Query::parse(&input), Err(SearchError::BadRequest(_))),
                    "{key}={raw}"
                );
            }
        }
        let oversized_targets = format!("1:{}", "0".repeat(MAX_TARGETS_RAW_BYTES));
        for raw in [
            "",
            "1",
            "1:0",
            "0:1",
            "1:3:4",
            "1:3,",
            &["1:2"; 21].join(","),
            &oversized_targets,
        ] {
            for p in [
                crate::parse_query(&format!("targets={raw}")),
                crate::post_params(serde_json::json!({"targets":raw}).to_string().as_bytes())
                    .unwrap(),
            ] {
                assert!(matches!(targets(&p), Err(SearchError::BadRequest(_))));
            }
        }
        assert!(targets(&Params::new()).is_err());
        assert!(crate::post_params("{".as_bytes()).is_err());
        assert!(crate::post_params(r#"{"sigungus":{}}"#.as_bytes()).is_err());
        let q = Query::parse(
            &crate::post_params(r#"{"sigungus":[1,2],"months":[2,12]}"#.as_bytes()).unwrap(),
        )
        .unwrap();
        assert_eq!(
            (q.districts, q.months, q.round, q.stack),
            (vec![1, 2], vec![2, 12], 1, 0)
        );
        let q_get = Query::parse(&crate::parse_query("sigungus=1%2C2&months=2%2C12")).unwrap();
        assert_eq!((q_get.districts, q_get.months), (vec![1, 2], vec![2, 12]));
        assert_eq!(
            targets(&crate::post_params(r#"{"targets":"1:2,1:3"}"#.as_bytes()).unwrap()).unwrap(),
            [(1, 2), (1, 3)]
        );
    }

    #[test]
    fn commutes_fail_closed_without_kakao_key() {
        let backend = Backend::new(crate::service::KakaoKey::from_option(None));
        let origin = GeocodedPoint {
            x: 127.0365,
            y: 37.5006,
            address: "서울특별시 강남구 역삼동 736".into(),
        };
        let routes = commutes(
            &backend,
            Some(&origin),
            ["서울특별시 강남구 삼성로 628"].into_iter(),
        );
        assert!(routes.is_empty());
    }

    fn candidate(code: u64, records: &[Record], addr: &str) -> PortfolioCandidate {
        let q = Query::parse(&crate::parse_query("sigungu=1&myStack=1&months=2")).unwrap();
        let inst = RawInstitution {
            institution_code: code,
            address: Some(addr.into()),
            ..Default::default()
        };
        let slots = vec![MobSlot2027 {
            start_date: "2027-03-01".into(),
            vacancy: 1,
            budae: None,
        }];
        PortfolioCandidate::new(Institution::new(inst, 1, "구", slots), 1, records, &q)
    }

    #[test]
    fn sums_slot_evidence_and_distinguishes_missing_years() {
        let record = |year, round, vacancy, first0, first1, first2, first3| Record {
            year,
            round,
            vacancy,
            first0,
            first1,
            first2,
            first3,
            first_choice_applicants: first0 + first1 + first2 + first3,
            second_choice_applicants: 3,
            jeon_gong_applicants: 1,
            ..Default::default()
        };
        let c = candidate(
            1,
            &[
                record(2025, 1, 7, 0, 3, 1, 1),
                record(2025, 1, 1, 1, 2, 3, 4),
                record(2025, 1, 0, 0, 0, 0, 0),
                record(2024, 1, 1, 0, 0, 1, 0),
                record(2026, 2, 4, 0, 0, 0, 0),
            ],
            "주소",
        );
        let y = &c.year_evidence[0];
        assert_eq!(
            (
                y.year,
                y.round,
                y.slot_count,
                y.total_vacancy,
                y.total_first_choice,
                y.total_second_choice
            ),
            (2025, 1, 3, 8, 15, 9)
        );
        assert_eq!(
            (
                y.higher_stack_applicants,
                y.same_stack_applicants,
                y.zero_stack_applicants,
                y.jeon_gong_applicants
            ),
            (9, 5, 1, 3)
        );
        assert_eq!(
            (
                y.unfilled_slots,
                y.cleared_higher_stack_slots,
                y.first_choice_rate
            ),
            (1, 1, Some(15.0 / 8.0))
        );
        assert_eq!(
            (
                c.observed_years,
                c.first_choice_unfilled_years,
                c.total_unfilled_history_slots
            ),
            (vec![2025, 2024], vec![2025], 1)
        );
        assert_eq!(c.same_stack_contest_ratio, 5.0 / 9.0);
    }

    #[test]
    fn labels_evidence_gaps() {
        let c = candidate(1, &[], "주소 * 학교 배정");
        assert_eq!(
            c.insufficient_evidence_reasons,
            [
                "동일 회차 과거 이력 없음",
                "본청 주소 기준 (실제 배치지 미정)",
                "2027 희망 월 공석 불일치"
            ]
        );
        let c = candidate(
            1,
            &[Record {
                year: 2025,
                round: 1,
                jeon_gong_applicants: 1,
                ..Default::default()
            }],
            "",
        );
        assert_eq!(
            c.insufficient_evidence_reasons,
            [
                "관측 연도 1년 이하",
                "과거 관측 공석 0명",
                "전공자 지원 포함 (기관별 우선순위 미공개)",
                "2027 희망 월 공석 불일치"
            ]
        );
    }

    #[test]
    fn pairs_distinct_codes_with_unfilled_evidence_first() {
        let a = candidate(1, &[], "");
        let b = candidate(2, &[], "");
        let safety = candidate(
            3,
            &[Record {
                year: 2026,
                round: 1,
                vacancy: 1,
                ..Default::default()
            }],
            "",
        );
        let second = [&a, &b, &safety];
        let result = pairs(&[&safety, &a], &second);
        assert_eq!(result[0].second_choice_code, 3);
        assert!(result
            .iter()
            .all(|p| p.first_choice_code != p.second_choice_code));
        assert!(pairs(&[&a], &[&a]).is_empty());
    }

    #[test]
    fn build_candidates_merges_multi_district_institution_and_dedups_records() {
        let q = Query::parse(&crate::parse_query("sigungus=1,2&myStack=0")).unwrap();
        let make_inst = |code, name: &str| RawInstitution {
            institution_code: code,
            name: name.into(),
            address: Some("서울 강남구 테헤란로 1".into()),
            ..Default::default()
        };
        let slot1 = MobSlot2027 {
            start_date: "2027-02-01".into(),
            vacancy: 2,
            budae: Some("육군훈련소".into()),
        };
        let slot2 = MobSlot2027 {
            start_date: "2027-05-01".into(),
            vacancy: 3,
            budae: None,
        };
        let regions = vec![
            Openings {
                district_name: "강남구".into(),
                institutions: vec![(make_inst(42, "공동기관"), 2, vec![slot1.clone()])],
            },
            Openings {
                district_name: "서초구".into(),
                institutions: vec![(make_inst(42, "공동기관"), 5, vec![slot1, slot2])],
            },
        ];
        let rec = Record {
            institution_code: 42,
            year: 2026,
            round: 1,
            start_date: "2027-02-01".into(),
            vacancy: 2,
            first_choice_applicants: 5,
            ..Default::default()
        };
        let mut records = HashMap::from([
            ((1, 42), vec![Record { ..rec.clone() }]),
            (
                (2, 42),
                vec![
                    rec,
                    Record {
                        institution_code: 42,
                        year: 2025,
                        round: 1,
                        start_date: "2026-02-01".into(),
                        vacancy: 3,
                        first_choice_applicants: 2,
                        ..Default::default()
                    },
                ],
            ),
        ]);
        let candidates = build_candidates(&[1, 2], regions, &mut records, &[(2, 2024)], &q);
        assert_eq!(candidates.len(), 1);
        let c = &candidates[0];
        assert_eq!(c.inst.sigungu_code, 1);
        assert_eq!(c.inst.sigungu_name, "강남구, 서초구");
        assert_eq!(c.total_quota_2027, 5);
        assert_eq!(c.inst.slots_2027.len(), 2);
        assert_eq!(c.observed_years, vec![2026, 2025]);
        assert_eq!(c.total_unfilled_history_slots, 1);
        assert!(c
            .insufficient_evidence_reasons
            .contains(&"일부 연도 모집 이력 조회 실패"));

        let backend = Backend::new(crate::service::KakaoKey::from_option(None));
        assert!(resolve_optional_origin(&backend, None).unwrap().is_none());
    }

    #[test]
    fn portfolio_handles_zero_history_zero_seat_and_single_district_multislot() {
        let q = Query::parse(&crate::parse_query("sigungu=1&myStack=0&months=3")).unwrap();
        // 과거 이력 0건 / 공석 0건 후보는 마감 경고를 붙이지 않으며 순위가 역전되지 않음
        let no_history = candidate(10, &[], "서울 강남구 1");
        assert!(no_history.warnings.is_empty());
        let zero_seat = candidate(
            11,
            &[Record {
                year: 2026,
                round: 1,
                vacancy: 0,
                first_choice_applicants: 0,
                ..Default::default()
            }],
            "서울 강남구 2",
        );
        assert!(zero_seat.warnings.is_empty());
        let real_observed = candidate(
            12,
            &[Record {
                year: 2026,
                round: 1,
                vacancy: 2,
                first0: 2,
                first_choice_applicants: 2,
                ..Default::default()
            }],
            "서울 강남구 3",
        );
        assert_eq!(real_observed.warnings, vec![CLOSED]);
        assert_eq!(
            first_order(&real_observed, &zero_seat),
            Ordering::Less,
            "real observed candidate with same cleared_ratio should outrank 0-seat candidate"
        );

        // 1지망 희망 월 공석이 비어 있을 때 complementary 문구 미부여
        let no_month_first = candidate(20, &[], "서울 1");
        let slot_feb = MobSlot2027 {
            start_date: "2027-02-01".into(),
            vacancy: 1,
            budae: None,
        };
        let q_feb = Query::parse(&crate::parse_query("sigungu=1&months=2")).unwrap();
        let feb_second = PortfolioCandidate::new(
            Institution::new(
                RawInstitution {
                    institution_code: 21,
                    ..Default::default()
                },
                1,
                "구",
                vec![slot_feb],
            ),
            1,
            &[],
            &q_feb,
        );
        let p = pairs(&[&no_month_first], &[&feb_second]);
        assert!(!p[0]
            .rationale
            .iter()
            .any(|r| r.contains("다른 날짜가 있습니다")));

        // 단일 지역 내 동일 날짜/공석/1지망이면서 스택이 다른 두 슬롯 보존 + Record 누락 필드 역직렬화
        let r_json: Record = serde_json::from_str(
            r#"{"institutionCode":42,"year":2026,"round":1,"startDate":"2026-03-01","vacancy":1,"firstChoiceApplicants":1,"secondChoiceApplicants":0,"first0":1,"first1":0,"first2":0,"first3":0}"#,
        )
        .unwrap();
        assert_eq!(r_json.jeon_gong_applicants, 0);
        let mut r2 = r_json.clone();
        r2.first0 = 0;
        r2.first3 = 1;
        let single_regions = vec![Openings {
            district_name: "강남구".into(),
            institutions: vec![(
                RawInstitution {
                    institution_code: 42,
                    name: "단일기관".into(),
                    ..Default::default()
                },
                1,
                vec![],
            )],
        }];
        let mut recs = HashMap::from([((1, 42), vec![r_json, r2])]);
        let single_out = build_candidates(&[1], single_regions, &mut recs, &[], &q);
        assert_eq!(single_out[0].year_evidence[0].slot_count, 2);

        // 다중 지역 2027 슬롯 병합 시 첫 지역의 동일 조건 복수 슬롯 보존 및 둘째 지역 중복 제거
        let dup_slot = MobSlot2027 {
            start_date: "2027-04-01".into(),
            vacancy: 2,
            budae: None,
        };
        let mut empty_records = HashMap::new();
        let multi_slot_out = build_candidates(
            &[1, 2],
            vec![
                Openings {
                    district_name: "강남구".into(),
                    institutions: vec![(
                        RawInstitution {
                            institution_code: 88,
                            name: "복수슬롯기관".into(),
                            ..Default::default()
                        },
                        4,
                        vec![dup_slot.clone(), dup_slot.clone()],
                    )],
                },
                Openings {
                    district_name: "서초구".into(),
                    institutions: vec![(
                        RawInstitution {
                            institution_code: 88,
                            name: "복수슬롯기관".into(),
                            ..Default::default()
                        },
                        2,
                        vec![dup_slot],
                    )],
                },
            ],
            &mut empty_records,
            &[],
            &q,
        );
        assert_eq!(multi_slot_out[0].total_quota_2027, 4);
        assert_eq!(multi_slot_out[0].inst.slots_2027.len(), 2);
    }

    #[test]
    fn portfolio_query_treats_blank_optional_fields_as_absent_and_keeps_sigungu_strict() {
        let blank_opts = Params::from([
            ("sigungu".to_string(), "11680".to_string()),
            ("round".to_string(), "".to_string()),
            ("myStack".to_string(), "  ".to_string()),
            ("months".to_string(), "".to_string()),
            ("maxTransitMin".to_string(), "".to_string()),
        ]);
        let q = Query::parse(&blank_opts).expect("blank optional scalars use defaults");
        assert_eq!(q.districts, vec![11680]);
        assert_eq!(q.round, 1);
        assert_eq!(q.stack, 0);
        assert!(q.months.is_empty());
        assert_eq!(q.max_minutes, None);

        let blank_sigungus = Params::from([("sigungus".to_string(), "".to_string())]);
        assert!(matches!(
            Query::parse(&blank_sigungus),
            Err(SearchError::BadRequest(_))
        ));
    }

    #[test]
    fn select_top_candidates_prevents_unrouted_jump_and_promotes_shared_address() {
        let pt = |i: usize| GeocodedPoint {
            x: 127.0 + i as f64 * 0.001,
            y: 37.5,
            address: format!("addr-{i}"),
        };
        let within_commute = Commute {
            distance_m: Some(1000),
            transit: Some(TransitRoute {
                minutes: 25.0,
                fare: 1500,
                transfers: 0,
                mode: "SUBWAY".into(),
            }),
            ..Default::default()
        };
        let over_commute = Commute {
            distance_m: Some(2000),
            transit: Some(TransitRoute {
                minutes: 60.0,
                fare: 1500,
                transfers: 1,
                mode: "BUS".into(),
            }),
            ..Default::default()
        };

        // Case 1: 15 routed candidates (14 within limit + 1 over limit) + 3 unrouted None candidates.
        // Unrouted None candidates must NOT jump ahead of the routed Some(false) candidate.
        let mut candidates = Vec::new();
        let mut coords = HashMap::new();
        let mut resolved = HashMap::new();
        for i in 1..=15usize {
            let addr = format!("addr-{i}");
            let mut c = candidate(i as u64, &[], &addr);
            coords.insert(addr.clone(), pt(i));
            let route = if i <= 14 {
                within_commute.clone()
            } else {
                over_commute.clone()
            };
            resolved.insert(addr, route);
            c.inst.commute.distance_m = Some(i as i64 * 100);
            candidates.push(c);
        }
        for i in 16..=18usize {
            let addr = format!("addr-{i}");
            let mut c = candidate(i as u64, &[], &addr);
            coords.insert(addr, pt(i));
            c.inst.commute.distance_m = Some(50);
            candidates.push(c);
        }
        apply_commute_routes(&mut candidates, &resolved, Some(45));
        let (first, _) = select_top_candidates(&candidates, &coords, &resolved);
        let first_codes: Vec<u64> = first
            .iter()
            .map(|&i| candidates[i].inst.institution_code)
            .collect();
        assert_eq!(first_codes.len(), 15);
        assert!(first_codes.contains(&15));
        assert!(!first_codes.contains(&16));

        // Case 2: candidate #19 shares the same cleaned address as a newly resolved Some(true)
        // route and must be promoted into top 15 while evicting the Some(false) candidate #15.
        let mut shared = candidate(19, &[], "addr-14 * 근무지 별도");
        shared.inst.is_hq_address = false;
        shared.inst.commute.distance_m = Some(500);
        candidates.push(shared);
        apply_commute_routes(&mut candidates, &resolved, Some(45));
        let (first_promoted, _) = select_top_candidates(&candidates, &coords, &resolved);
        let promoted_codes: Vec<u64> = first_promoted
            .iter()
            .map(|&i| candidates[i].inst.institution_code)
            .collect();
        assert_eq!(promoted_codes.len(), 15);
        assert!(promoted_codes.contains(&19));
        assert!(!promoted_codes.contains(&15));
    }

    #[test]
    fn portfolio_json_omits_origin_coordinates_and_includes_origin_address() {
        let p = Portfolio {
            origin_address: Some("서울 강남구 테헤란로 1".into()),
            failed_history_queries: Vec::new(),
            first_choice_candidates: Vec::new(),
            second_choice_candidates: Vec::new(),
            recommended_pairs: Vec::new(),
        };
        let value = serde_json::to_value(&p).unwrap();
        assert_eq!(value["originAddress"], "서울 강남구 테헤란로 1");
        assert!(value.get("origin").is_none());
        assert!(value.get("x").is_none());
        assert!(value.get("y").is_none());
    }

    #[test]
    fn zero_vacancy_two_year_history_explains_gap_and_cleared_ratio_ignores_zero_vacancy_rows() {
        let q = Query::parse(&crate::parse_query("sigungu=1&myStack=1&months=3")).unwrap();
        let make = |records: &[Record]| {
            PortfolioCandidate::new(
                Institution::new(
                    RawInstitution {
                        institution_code: 100,
                        address: Some("서울 강남구 테헤란로 1".into()),
                        ..Default::default()
                    },
                    1,
                    "강남구",
                    vec![MobSlot2027 {
                        start_date: "2027-03-01".into(),
                        vacancy: 2,
                        budae: None,
                    }],
                ),
                2,
                records,
                &q,
            )
        };

        let zero_two_years = make(&[
            Record {
                year: 2025,
                round: 1,
                vacancy: 0,
                ..Default::default()
            },
            Record {
                year: 2024,
                round: 1,
                vacancy: 0,
                ..Default::default()
            },
        ]);
        assert_eq!(zero_two_years.suitability, "근거 부족 참고");
        assert!(zero_two_years
            .insufficient_evidence_reasons
            .contains(&"과거 관측 공석 0명"));
        assert_eq!(zero_two_years.cleared_ratio, -1.0);

        let mixed = make(&[
            Record {
                year: 2025,
                round: 1,
                vacancy: 2,
                first_choice_applicants: 2,
                first0: 2,
                ..Default::default()
            },
            Record {
                year: 2025,
                round: 1,
                vacancy: 0,
                ..Default::default()
            },
            Record {
                year: 2024,
                round: 1,
                vacancy: 2,
                first_choice_applicants: 1,
                first0: 1,
                ..Default::default()
            },
            Record {
                year: 2024,
                round: 1,
                vacancy: 0,
                ..Default::default()
            },
        ]);
        assert_eq!(mixed.cleared_ratio, 1.0);
        assert_eq!(mixed.suitability, "안정권 참고");
    }

    #[test]
    fn push_missing_route_reason_distinguishes_car_only_missing() {
        let mut car_only_missing = candidate(1, &[], "서울 강남구 1");
        car_only_missing.inst.commute.transit = Some(TransitRoute {
            minutes: 20.0,
            fare: 1500,
            transfers: 0,
            mode: "SUBWAY".into(),
        });
        car_only_missing.inst.commute.car = None;
        push_missing_route_reason(&mut car_only_missing);
        assert!(car_only_missing
            .insufficient_evidence_reasons
            .contains(&"자동차 경로 미확인 (대중교통만 확인)"));
        assert!(!car_only_missing
            .insufficient_evidence_reasons
            .contains(&"통근 경로 미확인"));

        let mut key_missing = candidate(2, &[], "서울 강남구 2");
        key_missing.inst.commute.car = Some(CarRoute {
            minutes: 15.0,
            km: 5.0,
        });
        key_missing.inst.commute.transit_reason =
            Some(crate::service::TRANSIT_REASON_KEY_MISSING.into());
        push_missing_route_reason(&mut key_missing);
        assert!(key_missing
            .insufficient_evidence_reasons
            .contains(&"대중교통 키 미설정 (자동차 경로만 확인)"));

        let mut both_present = candidate(3, &[], "서울 강남구 3");
        both_present.inst.commute.car = Some(CarRoute {
            minutes: 15.0,
            km: 5.0,
        });
        both_present.inst.commute.transit = Some(TransitRoute {
            minutes: 20.0,
            fare: 1500,
            transfers: 0,
            mode: "SUBWAY".into(),
        });
        let before = both_present.insufficient_evidence_reasons.len();
        push_missing_route_reason(&mut both_present);
        assert_eq!(both_present.insufficient_evidence_reasons.len(), before);
    }
}
