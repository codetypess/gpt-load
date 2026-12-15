package pricing

import (
	"bytes"
	"encoding/json"
	"errors"
	"math/big"
	"strconv"
	"strings"
)

// PriceMultiplier 以百万分之一为单位保存价格倍率，零值表示零倍。
type PriceMultiplier int64

const DefaultPriceMultiplier PriceMultiplier = 1_000_000

// PriceMultipliers 是本次请求冻结的价格倍率。v7 及以前未记录模型倍率，按 1 倍处理。
type PriceMultipliers struct {
	Model     *PriceMultiplier `json:"model,omitempty"`
	Group     PriceMultiplier  `json:"group"`
	AccessKey PriceMultiplier  `json:"access_key"`
}

// ParsePriceMultiplier 解析最多六位小数、范围为 0 到 1000 的十进制倍率。
func ParsePriceMultiplier(value string) (PriceMultiplier, error) {
	integer, fraction, hasFraction := strings.Cut(value, ".")
	if integer == "" || !decimalDigits(integer) || len(fraction) > 6 ||
		(hasFraction && (fraction == "" || !decimalDigits(fraction))) {
		return 0, errors.New("price multiplier must be a non-negative decimal with at most six decimal places")
	}
	wholeText := strings.TrimLeft(integer, "0")
	if wholeText == "" {
		wholeText = "0"
	}
	whole, err := strconv.ParseInt(wholeText, 10, 64)
	if err != nil || whole > 1000 {
		return 0, errors.New("price multiplier must be between 0 and 1000")
	}
	decimals, err := strconv.ParseInt(fraction+strings.Repeat("0", 6-len(fraction)), 10, 64)
	if err != nil {
		return 0, errors.New("price multiplier has invalid decimal places")
	}
	parsed := PriceMultiplier(whole*int64(DefaultPriceMultiplier) + decimals)
	if !parsed.Valid() {
		return 0, errors.New("price multiplier must be between 0 and 1000")
	}
	return parsed, nil
}

// FormatPriceMultiplier 返回倍率的规范十进制表示。
func FormatPriceMultiplier(value PriceMultiplier) string {
	whole := strconv.FormatInt(int64(value/DefaultPriceMultiplier), 10)
	fraction := int64(value % DefaultPriceMultiplier)
	if fraction == 0 {
		return whole
	}
	if fraction < 0 {
		fraction = -fraction
		if whole == "0" {
			whole = "-0"
		}
	}
	fractionText := strconv.FormatInt(fraction, 10)
	return whole + "." + strings.TrimRight(strings.Repeat("0", 6-len(fractionText))+fractionText, "0")
}

// Valid 判断倍率是否在允许范围内。
func (value PriceMultiplier) Valid() bool { return value >= 0 && value <= 1_000_000_000 }

// MarshalJSON 将精确倍率输出为字符串，避免客户端浮点转换。
func (value PriceMultiplier) MarshalJSON() ([]byte, error) {
	if !value.Valid() {
		return nil, errors.New("invalid price multiplier")
	}
	return json.Marshal(FormatPriceMultiplier(value))
}

// UnmarshalJSON 仅接受明确的十进制字符串，null 不表示默认值。
func (value *PriceMultiplier) UnmarshalJSON(data []byte) error {
	var text *string
	if err := json.Unmarshal(data, &text); err != nil {
		return err
	}
	if text == nil {
		return errors.New("price multiplier must be a decimal string")
	}
	parsed, err := ParsePriceMultiplier(*text)
	if err != nil {
		return err
	}
	*value = parsed
	return nil
}

func (multipliers PriceMultipliers) valid() bool {
	return multipliers.Group.Valid() && multipliers.AccessKey.Valid() &&
		(multipliers.Model == nil || multipliers.Model.Valid())
}

// UnmarshalJSON 要求分组和密钥倍率显式存在，模型倍率由回执版本决定。
func (multipliers *PriceMultipliers) UnmarshalJSON(data []byte) error {
	var fields struct {
		Model     json.RawMessage  `json:"model"`
		Group     *PriceMultiplier `json:"group"`
		AccessKey *PriceMultiplier `json:"access_key"`
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&fields); err != nil {
		return err
	}
	if fields.Group == nil || fields.AccessKey == nil {
		return errors.New("group and access key price multipliers are required")
	}
	var model *PriceMultiplier
	if len(fields.Model) > 0 {
		model = new(PriceMultiplier)
		if err := json.Unmarshal(fields.Model, model); err != nil {
			return err
		}
	}
	*multipliers = PriceMultipliers{Model: model, Group: *fields.Group, AccessKey: *fields.AccessKey}
	return nil
}

// applyPriceMultipliers 对原有纳美元总额一次应用全部倍率，倍率之间不舍入。
func applyPriceMultipliers(amount NanoUSD, multipliers PriceMultipliers) (NanoUSD, bool) {
	if amount < 0 || !multipliers.valid() {
		return 0, false
	}
	numerator := big.NewInt(int64(amount))
	numerator.Mul(numerator, big.NewInt(int64(multipliers.Group)))
	numerator.Mul(numerator, big.NewInt(int64(multipliers.AccessKey)))
	denominator := big.NewInt(int64(DefaultPriceMultiplier) * int64(DefaultPriceMultiplier))
	if multipliers.Model != nil {
		numerator.Mul(numerator, big.NewInt(int64(*multipliers.Model)))
		denominator.Mul(denominator, big.NewInt(int64(DefaultPriceMultiplier)))
	}
	quotient, remainder := new(big.Int), new(big.Int)
	quotient.QuoRem(numerator, denominator, remainder)
	remainder.Lsh(remainder, 1)
	if remainder.Cmp(denominator) >= 0 {
		quotient.Add(quotient, big.NewInt(1))
	}
	if !quotient.IsInt64() {
		return 0, false
	}
	return NanoUSD(quotient.Int64()), true
}
