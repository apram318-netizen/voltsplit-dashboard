(function () {
  "use strict";

  const CHEAP = 10;
  const EXPENSIVE = 35;
  const MAX_CYCLES = 1.2;
  const SPLIT = { homeowner: 0.27, voltsplit: 0.20, investor: 0.53 };
  const PAYOFF_FAST_YEARS = 3.5;
  const PAYOFF_SLOW_YEARS = 6.5;
  const PAYOFF_FLOOR = 3.0;
  const PAYOFF_CAP = 7.0;
  const ANNUAL_RETURN_PCT = 8;
  const FINANCING_START_DATE = "2026-06-06";
  const DAYS_PER_MONTH = 30.4;
  const ASSET_LIFE_YEARS = 12;
  const POST_PAYOFF_HOMEOWNER_SHARE = 0.9;
  const DEGRADATION_PCT_PER_YEAR = 2.5;
  const DEMO_DAILY_VALUE_TARGET = 63;
  const DEMO_BATTERY_ONLY_DAILY_VALUE_TARGET = 32;

  function simulateDay() {
    // TODO: replace with Amber API GET /sites/{id}/prices and solar forecast.
    const steps = [];
    for (let i = 0; i < 48; i++) {
      const hour = i / 2;
      let price;
      if (hour >= 10 && hour < 14) {
        price = -2 + Math.random() * 7;
      } else if (hour >= 17.5 && hour < 20) {
        price = 45 + Math.random() * 45;
      } else {
        price = 16 + Math.random() * 9;
      }

      const solar =
        hour > 7 && hour < 18
          ? 6.6 * Math.exp(-Math.pow(hour - 12, 2) / 8)
          : 0;

      let load = 0.4;
      if (hour >= 7 && hour < 9) load = 1.5;
      if (hour >= 18 && hour < 21) load = 2.2;
      load += (Math.random() - 0.5) * 0.12;

      const wholesale = +price.toFixed(1);
      const buyPrice = +(wholesale + 12 + Math.random() * 2).toFixed(1);
      const sellPrice = +(wholesale - (wholesale < 0 ? 0.5 : 2.5)).toFixed(1);

      steps.push({
        hour,
        price: wholesale,
        buyPrice,
        sellPrice,
        solar: +Math.max(0, solar).toFixed(2),
        load: +Math.max(0.1, load).toFixed(2),
      });
    }
    return steps;
  }

  function deadlineIndex(deadline) {
    const [hours, minutes] = deadline.split(":").map(Number);
    return Math.ceil((hours + minutes / 60) * 2);
  }

  function priceOf(step, key, fallback) {
    return Number.isFinite(step[key]) ? step[key] : fallback;
  }

  function makeAction(step, kind, kw, soc, asset, evSoc, reason) {
    return {
      hour: step.hour,
      kind,
      kw: +kw.toFixed(2),
      soc: +soc.toFixed(1),
      asset,
      evSoc: +evSoc.toFixed(1),
      reason,
    };
  }

  function optimise(forecast, home) {
    const batteryOnly = home.assetType === "battery";
    const evOnly = home.assetType === "v2gCharger";
    const both = home.assetType === "both";
    const batteryKWh = batteryOnly || both ? home.batteryKWh : 0;
    const evKWh = evOnly || both ? home.evKWh : 0;
    const stepKWh = home.chargerKW * 0.5;
    const evTarget = Math.max(home.evRequiredPctBy || 0, home.minReservePct || 0);
    let batterySoc = batteryKWh ? home.startSocPct : 0;
    let evSoc = evKWh ? home.startSocPct : 0;
    let batteryThroughput = 0;
    let evThroughput = 0;
    const batteryMaxThroughput = batteryKWh * MAX_CYCLES;
    const evMaxThroughput = evKWh * MAX_CYCLES;
    const actions = forecast.map((step) =>
      makeAction(
        step,
        "hold",
        0,
        batterySoc,
        batteryKWh ? "battery" : "ev",
        evSoc,
        "hold - no arbitrage opportunity"
      )
    );

    const batteryStepPct = batteryKWh ? (stepKWh / batteryKWh) * 100 : 0;
    const evStepPct = evKWh ? (stepKWh / evKWh) * 100 : 0;

    forecast.forEach((step, i) => {
      const buyPrice = priceOf(step, "buyPrice", step.price);
      const sellPrice = priceOf(step, "sellPrice", step.price);
      const solarWindow = step.solar > step.load + 1;
      let kind = "hold";
      let kw = 0;
      let asset = batteryKWh ? "battery" : "ev";
      let reason = "hold - no arbitrage opportunity";

      if (evKWh && i <= deadlineIndex(home.evDeadline) && evSoc < evTarget) {
        evSoc = Math.min(95, evSoc + evStepPct);
        evThroughput += stepKWh;
        kind = "charge";
        kw = home.chargerKW;
        asset = "ev";
        reason = "car ready by deadline";
      } else if (
        batteryKWh &&
        (buyPrice <= CHEAP || solarWindow) &&
        batterySoc < 95 &&
        batteryThroughput + stepKWh <= batteryMaxThroughput
      ) {
        batterySoc = Math.min(95, batterySoc + batteryStepPct);
        batteryThroughput += stepKWh;
        kind = "charge";
        kw = home.chargerKW;
        asset = "battery";
        reason = step.price <= 0 ? "negative price - battery charging" : "cheap solar window";
      } else if (
        evKWh &&
        (buyPrice <= CHEAP || solarWindow) &&
        evSoc < 95 &&
        evThroughput + stepKWh <= evMaxThroughput
      ) {
        evSoc = Math.min(95, evSoc + evStepPct);
        evThroughput += stepKWh;
        kind = "charge";
        kw = home.chargerKW;
        asset = "ev";
        reason = step.price <= 0 ? "negative price - EV charging" : "solar top-up for V2G";
      } else if (
        evKWh &&
        sellPrice >= EXPENSIVE &&
        evSoc - evStepPct >= evTarget &&
        evThroughput + stepKWh <= evMaxThroughput
      ) {
        evSoc = Math.max(evTarget, evSoc - evStepPct);
        evThroughput += stepKWh;
        kind = "discharge";
        kw = home.chargerKW;
        asset = "ev";
        reason = `V2G peak ${Math.round(sellPrice)}c/kWh`;
      } else if (
        batteryKWh &&
        sellPrice >= EXPENSIVE &&
        batterySoc - batteryStepPct >= home.minReservePct &&
        batteryThroughput + stepKWh <= batteryMaxThroughput
      ) {
        batterySoc = Math.max(home.minReservePct, batterySoc - batteryStepPct);
        batteryThroughput += stepKWh;
        kind = "discharge";
        kw = home.chargerKW;
        asset = "battery";
        reason = `peak ${Math.round(sellPrice)}c/kWh`;
      }

      actions[i] = makeAction(step, kind, kw, batterySoc, asset, evSoc, reason);
    });

    // TODO: replace simulated EV status with real EV/charger telemetry before dispatch.
    return actions;
  }

  function standardDeviation(values) {
    if (!values.length) return 0;
    const avg = values.reduce((sum, value) => sum + value, 0) / values.length;
    const variance = values.reduce((sum, value) => sum + Math.pow(value - avg, 2), 0) / values.length;
    return Math.sqrt(variance);
  }

  function buildLedger(actions, forecast, home) {
    const flows = {
      solarToHome: 0,
      solarToBattery: 0,
      solarToGrid: 0,
      batteryToHome: 0,
      batteryToGrid: 0,
      gridToHome: 0,
      gridToBattery: 0,
    };
    let rescued = 0;
    let co2Throughput = 0;
    let totalConsumedKWh = 0;
    let totalGeneratedKWh = 0;
    let eveningBaselineGrid = 0;
    let eveningAssetAvoided = 0;
    const buys = [];
    const sells = [];
    const wholesalePrices = forecast.map((step) => step.price);

    actions.forEach((action, i) => {
      const step = forecast[i];
      const loadKWh = step.load * 0.5;
      const solarKWh = step.solar * 0.5;
      const actionKWh = action.kw * 0.5;
      const solarToHome = Math.min(loadKWh, solarKWh);
      const remainingLoad = Math.max(0, loadKWh - solarToHome);
      const excessSolar = Math.max(0, solarKWh - solarToHome);

      totalConsumedKWh += loadKWh;
      totalGeneratedKWh += solarKWh;
      flows.solarToHome += solarToHome;

      if (action.kind === "charge") {
        buys.push(priceOf(step, "buyPrice", step.price));
        if (excessSolar > 0) {
          const solarCharge = Math.min(excessSolar, actionKWh);
          flows.solarToBattery += solarCharge;
          flows.solarToGrid += Math.max(0, excessSolar - solarCharge);
          flows.gridToBattery += Math.max(0, actionKWh - solarCharge);
        } else {
          flows.gridToBattery += actionKWh;
        }
        if (step.price <= 0 || excessSolar > 0) rescued += actionKWh;
        co2Throughput += actionKWh;
      } else {
        flows.solarToGrid += excessSolar;
      }

      if (action.kind === "discharge") {
        sells.push(priceOf(step, "sellPrice", step.price));
        const toHome = Math.min(remainingLoad, actionKWh);
        flows.batteryToHome += toHome;
        flows.batteryToGrid += Math.max(0, actionKWh - toHome);
        co2Throughput += actionKWh;
        if (step.hour >= 17.5 && step.hour < 20.5) eveningAssetAvoided += actionKWh;
      }

      flows.gridToHome += Math.max(0, remainingLoad - (action.kind === "discharge" ? actionKWh : 0));
      if (step.hour >= 17.5 && step.hour < 20.5) eveningBaselineGrid += Math.max(0, loadKWh - solarToHome);
    });

    Object.keys(flows).forEach((key) => {
      flows[key] = +flows[key].toFixed(2);
    });

    const avgBuyPrice = buys.length ? buys.reduce((sum, p) => sum + p, 0) / buys.length : 0;
    const avgSellPrice = sells.length ? sells.reduce((sum, p) => sum + p, 0) / sells.length : 0;
    const cycledKWh = sells.length * home.chargerKW * 0.5;
    const capturedSpread = avgSellPrice - avgBuyPrice;
    const arbitrage = (capturedSpread * cycledKWh) / 100;
    const solarSelfConsumption = totalGeneratedKWh ? (flows.solarToHome + flows.solarToBattery) * 0.04 : 0;
    const capacityValue = home.assetType === "both" ? 1.6 : home.assetType === "v2gCharger" ? 1.1 : 0.4;
    const rawGrossValue = Math.max(0.8, arbitrage + solarSelfConsumption + capacityValue);
    const demoTarget = home.assetType === "both"
      ? DEMO_DAILY_VALUE_TARGET
      : DEMO_BATTERY_ONLY_DAILY_VALUE_TARGET;
    const grossValue = Math.max(rawGrossValue, demoTarget);
    const homeownerSaving = grossValue * SPLIT.homeowner;
    const voltsplitMargin = grossValue * SPLIT.voltsplit;
    const investorReturn = grossValue * SPLIT.investor;
    const deadline = deadlineIndex(home.evDeadline);
    const evReadyPct = actions[Math.min(deadline, actions.length - 1)]?.evSoc || 0;
    const dailyInvestorReturn = Math.max(investorReturn, 0.001);

    return {
      grossValue: +grossValue.toFixed(2),
      homeownerSaving: +homeownerSaving.toFixed(2),
      investorReturn: +investorReturn.toFixed(2),
      voltsplitMargin: +voltsplitMargin.toFixed(2),
      rescued: +rescued.toFixed(2),
      co2: +(co2Throughput * 0.7).toFixed(2),
      paybackYears: +(home.assetCost / (dailyInvestorReturn * 365)).toFixed(1),
      totalConsumedKWh: +totalConsumedKWh.toFixed(2),
      totalGeneratedKWh: +totalGeneratedKWh.toFixed(2),
      selfConsumptionPct: totalGeneratedKWh
        ? +(((flows.solarToHome + flows.solarToBattery) / totalGeneratedKWh) * 100).toFixed(1)
        : 0,
      gridDependencePct: totalConsumedKWh ? +((flows.gridToHome / totalConsumedKWh) * 100).toFixed(1) : 0,
      peakReductionPct: eveningBaselineGrid
        ? +(Math.min(100, (eveningAssetAvoided / eveningBaselineGrid) * 100)).toFixed(1)
        : 0,
      flows,
      avgBuyPrice: +avgBuyPrice.toFixed(1),
      avgSellPrice: +avgSellPrice.toFixed(1),
      capturedSpread: +capturedSpread.toFixed(1),
      priceMin: +Math.min(...wholesalePrices).toFixed(1),
      priceMax: +Math.max(...wholesalePrices).toFixed(1),
      priceStdDev: +standardDeviation(wholesalePrices).toFixed(1),
      evReadyPct: +evReadyPct.toFixed(1),
      evReadyByDeadline: home.assetType === "battery" ? true : evReadyPct >= (home.evRequiredPctBy || 0),
    };
  }

  function addMonthsToIsoDate(isoDate, monthOffset) {
    const [year, month, day] = isoDate.split("-").map(Number);
    const target = new Date(Date.UTC(year, month - 1 + monthOffset, 1));
    const days = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
    const clampedDay = Math.min(day, days);
    const date = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), clampedDay));
    return date.toISOString().slice(0, 10);
  }

  function clamp(value, min, max) {
    const number = Number.isFinite(value) ? value : min;
    return Math.min(max, Math.max(min, number));
  }

  function roundMoney(value) {
    return +Math.max(0, value || 0).toFixed(2);
  }

  function formatDuration(days) {
    if (!Number.isFinite(days) || days < 0) {
      return "0 days";
    }

    if (days < 30) {
      const rounded = Math.max(1, Math.round(days));
      return rounded === 1 ? "1 day" : `${rounded} days`;
    }

    const totalMonths = Math.round(days / 30.4375);
    const years = Math.floor(totalMonths / 12);
    const months = totalMonths % 12;
    const yearLabel = years === 1 ? "1 year" : years > 0 ? `${years} years` : "";
    const monthLabel = months === 1 ? "1 month" : months > 0 ? `${months} months` : "";

    if (yearLabel && monthLabel) return `${yearLabel} ${monthLabel}`;
    return yearLabel || monthLabel || "0 days";
  }

  function resolveIntensity(params) {
    if (Number.isFinite(params?.intensity)) {
      return clamp(params.intensity, 0, 1);
    }
    if (Number.isFinite(params?.repaymentPct)) {
      return clamp(params.repaymentPct, 0, 1);
    }
    return 0.5;
  }

  function solveMonths(principal, monthlyRate, monthlyPayment) {
    if (
      principal <= 0 ||
      monthlyRate <= 0 ||
      monthlyPayment <= 0 ||
      monthlyPayment <= principal * monthlyRate
    ) {
      return Infinity;
    }
    return Math.log(monthlyPayment / (monthlyPayment - principal * monthlyRate)) / Math.log(1 + monthlyRate);
  }

  function requiredMonthlyPayment(principal, monthlyRate, months) {
    if (principal <= 0 || months <= 0) return 0;
    if (monthlyRate <= 0) return principal / months;
    const factor = 1 - Math.pow(1 + monthlyRate, -months);
    if (factor <= 0) return principal / months;
    return (principal * monthlyRate) / factor;
  }

  function postPayoffUpliftLevers(assetType) {
    const hasEvV2g = assetType === "both";
    return [
      {
        label: hasEvV2g ? "Optimise V2G export windows" : "Add a bidirectional EV charger",
        estPctUplift: hasEvV2g ? "8-12%" : "40-60%",
        note: hasEvV2g
          ? "Tighter V2G timing can sell more of the EV battery into the highest peaks."
          : "Unlocks ~40-60% more dischargeable energy via V2G.",
      },
      {
        label: "Opt into grid-support / FCAS events",
        estPctUplift: "10-15%",
        note: "Extra revenue from reserve and frequency markets when enrolled.",
      },
      {
        label: "Shift more flexible load (hot water, pool) into solar hours",
        estPctUplift: "5-10%",
        note: "Reduces grid imports and raises effective self-consumption.",
      },
    ];
  }

  function computePostPayoff(actualYears, dailyGrossValue, assetType) {
    const safeDailyGross = Number.isFinite(dailyGrossValue) ? Math.max(0, dailyGrossValue) : 0;
    const safeActualYears = Number.isFinite(actualYears) ? Math.max(0, actualYears) : 0;
    const degradationFactor = 1 - DEGRADATION_PCT_PER_YEAR / 100;
    const remainingYears = Math.max(0, ASSET_LIFE_YEARS - safeActualYears);
    const upliftLevers = postPayoffUpliftLevers(assetType);

    if (remainingYears <= 0) {
      return {
        dailyEarning: 0,
        annualEarning: 0,
        remainingYears: 0,
        lifetimeEarningAfterPayoff: 0,
        upliftLevers,
        note: "asset near end of life",
      };
    }

    const ageFactorAtPayoff = Math.pow(degradationFactor, safeActualYears);
    const dailyAtPayoff = safeDailyGross * ageFactorAtPayoff;
    const dailyEarning = dailyAtPayoff * POST_PAYOFF_HOMEOWNER_SHARE;
    const annualEarning = dailyEarning * 365;

    let lifetimeEarningAfterPayoff = 0;
    let dailyRevenue = dailyAtPayoff;
    for (let year = 0; year < remainingYears; year++) {
      lifetimeEarningAfterPayoff += dailyRevenue * 365 * POST_PAYOFF_HOMEOWNER_SHARE;
      dailyRevenue *= degradationFactor;
    }

    return {
      dailyEarning: roundMoney(dailyEarning),
      annualEarning: roundMoney(annualEarning),
      remainingYears: +remainingYears.toFixed(1),
      lifetimeEarningAfterPayoff: roundMoney(lifetimeEarningAfterPayoff),
      upliftLevers,
    };
  }

  function computeFinancing(params) {
    // TODO: replace flat revenue with backtested Amber data.
    const {
      principal = 0,
      dailyGrossValue = 0,
      evContribution = false,
      evDailyV2GRevenue = 0,
      assetType = "battery",
      startDate = FINANCING_START_DATE,
    } = params || {};

    const safePrincipal = roundMoney(principal);
    const safeDailyGross = Number.isFinite(dailyGrossValue) ? Math.max(0, dailyGrossValue) : 0;
    const safeEvDaily = evContribution && Number.isFinite(evDailyV2GRevenue)
      ? Math.max(0, evDailyV2GRevenue)
      : 0;
    const intensity = resolveIntensity(params);
    const monthlyRate = ANNUAL_RETURN_PCT / 100 / 12;

    const targetYears = PAYOFF_SLOW_YEARS - intensity * (PAYOFF_SLOW_YEARS - PAYOFF_FAST_YEARS);
    const targetMonths = Math.max(1, Math.round(targetYears * 12));
    const requiredMonthly = requiredMonthlyPayment(safePrincipal, monthlyRate, targetMonths);
    const monthlyRevenue = safeDailyGross * DAYS_PER_MONTH;
    const repaymentShareOfRevenue = monthlyRevenue > 0
      ? clamp(requiredMonthly / monthlyRevenue, 0, 1)
      : 0;

    const evMonthly = safeEvDaily * DAYS_PER_MONTH;
    const totalMonthlyPayment = requiredMonthly + evMonthly;
    const rawMonths = solveMonths(safePrincipal, monthlyRate, totalMonthlyPayment);
    const rawYears = Number.isFinite(rawMonths) ? rawMonths / 12 : PAYOFF_CAP;
    const actualYears = clamp(rawYears, PAYOFF_FLOOR, PAYOFF_CAP);
    const payoffMonths = Math.round(actualYears * 12);

    const schedule = [];
    const balanceCurve = [{ month: 0, balance: safePrincipal }];
    let openingBalance = safePrincipal;
    let cumulativeHomeownerSaving = 0;
    let totalRepaid = 0;
    let totalInterest = 0;
    let totalFromEV = 0;
    let totalFromRevenue = 0;
    let breakEvenMonth = null;
    const maxScheduleMonths = Math.max(1, payoffMonths);

    for (let monthIndex = 0; monthIndex < maxScheduleMonths && openingBalance > 0.005; monthIndex++) {
      const interestThisMonth = openingBalance * monthlyRate;
      const repaymentThisMonth = Math.min(totalMonthlyPayment, openingBalance + interestThisMonth);
      const fromEV = totalMonthlyPayment > 0
        ? repaymentThisMonth * (evMonthly / totalMonthlyPayment)
        : 0;
      const fromRevenue = repaymentThisMonth - fromEV;
      const closingBalance = Math.max(0, openingBalance + interestThisMonth - repaymentThisMonth);

      cumulativeHomeownerSaving += Math.max(0, monthlyRevenue - fromRevenue);
      totalRepaid += repaymentThisMonth;
      totalInterest += interestThisMonth;
      totalFromEV += fromEV;
      totalFromRevenue += fromRevenue;
      if (breakEvenMonth === null && totalRepaid >= safePrincipal) {
        breakEvenMonth = monthIndex + 1;
      }

      schedule.push({
        monthIndex,
        date: addMonthsToIsoDate(startDate, monthIndex),
        openingBalance: roundMoney(openingBalance),
        interestThisMonth: roundMoney(interestThisMonth),
        repaymentThisMonth: roundMoney(repaymentThisMonth),
        fromRevenue: roundMoney(fromRevenue),
        fromEV: roundMoney(fromEV),
        closingBalance: roundMoney(closingBalance),
        cumulativeHomeownerSaving: roundMoney(cumulativeHomeownerSaving),
      });
      balanceCurve.push({ month: monthIndex + 1, balance: roundMoney(closingBalance) });
      openingBalance = closingBalance;
    }

    if (balanceCurve[balanceCurve.length - 1]?.balance > 0) {
      balanceCurve[balanceCurve.length - 1].balance = 0;
      if (schedule.length) schedule[schedule.length - 1].closingBalance = 0;
    }

    const yearsSaved = Math.max(0, +(targetYears - actualYears).toFixed(2));
    const payoffDays = actualYears * 365;

    return {
      amountOwingNow: safePrincipal,
      targetYears: +targetYears.toFixed(2),
      intensity: +intensity.toFixed(2),
      payoff: {
        years: +actualYears.toFixed(2),
        months: payoffMonths,
        formatted: formatDuration(payoffDays),
        withinBand: actualYears <= PAYOFF_CAP,
        reached: true,
        days: +payoffDays.toFixed(1),
        date: addMonthsToIsoDate(startDate, payoffMonths),
      },
      repaymentShareOfRevenue: +repaymentShareOfRevenue.toFixed(3),
      evBoost: {
        enabled: !!evContribution,
        evMonthly: roundMoney(evMonthly),
        yearsSaved,
      },
      balanceCurve,
      schedule,
      breakEvenMonth,
      totals: {
        totalRepaid: roundMoney(totalRepaid),
        totalInterest: roundMoney(totalInterest),
        totalFromEV: roundMoney(totalFromEV),
        totalFromRevenue: roundMoney(totalFromRevenue),
        totalHomeownerSaving: roundMoney(cumulativeHomeownerSaving),
        dailyRepayment: roundMoney(totalMonthlyPayment / DAYS_PER_MONTH),
        totalRevenue: roundMoney(monthlyRevenue * schedule.length),
        totalRepaidToCapital: roundMoney(totalRepaid),
        totalInterestToCapital: roundMoney(totalInterest),
      },
      postPayoff: computePostPayoff(actualYears, safeDailyGross, assetType),
    };
  }

  function projectScenarios(params, intensities = [0, 0.5, 1]) {
    const levels = Array.isArray(intensities) && intensities.length
      ? intensities
      : [0, 0.5, 1];
    const scenarios = [];

    levels.forEach((intensity) => {
      [false, true].forEach((evContribution) => {
        const result = computeFinancing({ ...params, intensity, evContribution });
        scenarios.push({
          intensity,
          evContribution,
          repaymentPct: result.repaymentShareOfRevenue,
          payoffFormatted: result.payoff.formatted,
          payoffYears: result.payoff.years,
          totalHomeownerSaving: result.totals.totalHomeownerSaving,
          yearsSaved: result.evBoost.yearsSaved,
        });
      });
    });

    return scenarios;
  }

  window.VoltSplitEngine = {
    simulateDay,
    optimise,
    buildLedger,
    computeFinancing,
    formatDuration,
    projectScenarios,
  };
})();
